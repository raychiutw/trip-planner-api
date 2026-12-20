/**
 * Email service — sync send via mac mini Gmail SMTP over Tailscale Funnel.
 *
 * **Stack rewrite**（2026-05-02-email-and-trigger-silent-fail-fix）：
 * 從 Resend HTTP API 改成 fetch ${TRIPLINE_API_URL}/internal/mail/send
 * （mac mini scripts/tripline-api-server.ts），由 mac mini 用 nodemailer +
 * Gmail SMTP 寄出。
 *
 * 為何脫 Resend：
 *   1. trip-planner-dby.pages.dev 是 CF Pages 預設 domain，無法驗 DKIM；
 *      Resend 拒收。
 *   2. Vendor lock-in — 跟 OSM 整合決策一致，能脫離 vendor 就脫。
 *   3. mac mini 已是 always-on infrastructure，沿用同一條 funnel 就好。
 *
 * Behaviour:
 *   - sync await mac mini 寄完才回（user 點 → 等 1-3s → 看到結果）
 *   - 任何失敗（env 缺 / fetch 失敗 / mac mini 5xx）→ throw EmailError
 *   - 4 個 oauth/permissions endpoint catch EmailError → audit + telegram + 500
 *     誠實顯示「寄送失敗，請稍後再試」(Q7 全 endpoint 不豁免)
 *
 * Required env：
 *   TRIPLINE_API_URL    — mac mini funnel URL (e.g. https://...:8443)
 *   TRIPLINE_API_SECRET — Bearer token，與 mac mini /internal/mail/send 同一組
 *   AGENT_SIGNING_KEY_MAIL — 選用；有設就改用簽章（ADR-0011），否則退回 Bearer
 */

import { agentAuthHeaders } from './signing';

export interface EmailEnv {
  TRIPLINE_API_URL?: string;
  TRIPLINE_API_SECRET?: string;
  /** 有設 → 改用簽章（purpose mail），不再帶 Bearer，也不要求 TRIPLINE_API_SECRET。 */
  AGENT_SIGNING_KEY_MAIL?: string;
  /**
   * Google Apps Script Web App 網址與共用密鑰（#1861，ADR-0018）。
   * 兩個都設 → 寄信改走 Apps Script；都沒設 → 沿用上面舊的 agent 路徑（過渡期，#1865 移除）。
   */
  MAIL_APPS_SCRIPT_URL?: string;
  MAIL_APPS_SCRIPT_SECRET?: string;
}

export interface SendEmailParams {
  to: string;
  subject: string;
  html: string;
  text?: string;
  template?: string;     // 給 mac mini 寫 audit log，例 'verification' | 'forgot-password' | 'reset-password' | 'invitation'
}

export interface SendEmailResult {
  ok: true;
  /** Gmail SMTP messageId（為了 ops 追溯） */
  id: string;
  /** mac mini 端 sendMail latency in ms */
  elapsed: number;
}

export class EmailError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const MAILER_TIMEOUT_MS = 10_000;

const APPS_SCRIPT_TIMEOUT_MS = 30_000; // 冷啟動 + 302 轉址較慢

/**
 * 寄信傳輸的單一切換判斷（sendEmail 與 isEmailConfigured 共用）：
 * 兩個新 secret 都設 → apps-script；都沒設 → legacy；只設一個 → misconfigured。
 */
function mailTransport(env: EmailEnv): 'apps-script' | 'legacy' | 'misconfigured' {
  const hasUrl = Boolean(env.MAIL_APPS_SCRIPT_URL);
  const hasSecret = Boolean(env.MAIL_APPS_SCRIPT_SECRET);
  if (hasUrl && hasSecret) return 'apps-script';
  if (!hasUrl && !hasSecret) return 'legacy';
  console.warn('[email] MAIL_APPS_SCRIPT_URL 與 MAIL_APPS_SCRIPT_SECRET 只設了其中一個，兩個必須一起設；寄信停用');
  return 'misconfigured';
}

export function isEmailConfigured(env: EmailEnv): boolean {
  const t = mailTransport(env);
  if (t === 'apps-script') return true;
  if (t === 'misconfigured') return false;
  return Boolean(env.TRIPLINE_API_URL && (env.TRIPLINE_API_SECRET || env.AGENT_SIGNING_KEY_MAIL));
}

/**
 * 單一純 email 檢查（沿用 agent mailer-handler 的防濫用規則）：
 * 拒絕逗號多收件人、`Name <addr>`、CR/LF header 注入。
 */
// 注意：apps-script/mail/Code.gs 的 isPlainEmail_ 是同一份規則的副本，兩處必須同步修改。
function isPlainEmail(addr: unknown): addr is string {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > 254) return false;
  if (/[\r\n,<>";]/.test(addr)) return false;
  return /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/.test(addr);
}

/**
 * 經 Google Apps Script Web App 寄信。
 *
 * 官方文件（developers.google.com/apps-script/guides/web、guides/content）：
 *  - doPost(e) 的事件物件只文件化 parameter / postData.contents 等，沒有 request header
 *    → 密鑰放在請求內容（JSON body），不放 header。
 *  - Web App 回應內容經一次性網址送達，客戶端須「follow redirects」（302）
 *    → fetch 用 redirect: 'follow'；ContentService 無法設 HTTP status，
 *    所以成功與否一律以回應 JSON 的 ok 欄位判定，不看 status。
 * 部署後需實測（見 apps-script/mail/README.md）。
 */
async function sendViaAppsScript(env: EmailEnv, params: SendEmailParams): Promise<SendEmailResult> {
  if (!env.MAIL_APPS_SCRIPT_URL) throw new EmailError('MAIL_APPS_SCRIPT_URL not configured', 500, null);
  if (!env.MAIL_APPS_SCRIPT_SECRET) throw new EmailError('MAIL_APPS_SCRIPT_SECRET not configured', 500, null);

  // SSRF／設定被竄改防護：密鑰只送往 script.google.com 的 Web App。
  try {
    const u = new URL(env.MAIL_APPS_SCRIPT_URL);
    if (u.protocol !== 'https:' || u.hostname !== 'script.google.com') {
      throw new Error(`host ${u.hostname} 不在 allowlist`);
    }
  } catch (err) {
    throw new EmailError(`MAIL_APPS_SCRIPT_URL invalid: ${(err as Error).message}`, 500, null);
  }
  if (!isPlainEmail(params.to)) {
    throw new EmailError('invalid to: must be a single plain email', 400, null);
  }

  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), APPS_SCRIPT_TIMEOUT_MS);
  let res: Response;
  let raw: string;
  try {
    res = await fetch(env.MAIL_APPS_SCRIPT_URL, {
      method: 'POST',
      // text/plain：Apps Script 的 postData.contents 取原文，自行 JSON.parse
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        secret: env.MAIL_APPS_SCRIPT_SECRET,
        to: params.to,
        subject: params.subject,
        html: params.html,
        ...(params.text ? { text: params.text } : {}),
        ...(params.template ? { template: params.template } : {}),
      }),
      redirect: 'follow',
      signal: ctrl.signal,
    });
    raw = await res.text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 逾時時 Apps Script 可能已寄出，訊息註明避免使用者重試後收到兩封卻無從判斷
    const hint = ctrl.signal.aborted ? '（逾時，信件可能已送達）' : '';
    throw new EmailError(`Mailer fetch failed: ${msg}${hint}`, 0, null);
  } finally {
    clearTimeout(timer);
  }

  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    /* 非 JSON（例如 Google 登入／錯誤頁）— 視為失敗 */
  }

  if (!res.ok) {
    const e = body?.error;
    throw new EmailError(`Mailer responded ${res.status}${typeof e === 'string' ? `: ${e}` : ''}`, res.status, body);
  }
  if (!body) throw new EmailError('Mailer response is not JSON', res.status, null);
  if (body.ok !== true) {
    const e = body.error;
    // 讓依 status>=400 的監控抓得到：配額 429、密鑰錯 401、其他 502
    const status = e === 'quota_exceeded' ? 429 : e === 'unauthorized' ? 401 : 502;
    throw new EmailError(`Mailer error${typeof e === 'string' ? `: ${e}` : ''}`, status, body);
  }
  const id = typeof body.id === 'string' && body.id ? body.id : 'apps-script';
  return { ok: true, id, elapsed: Date.now() - t0 };
}

export async function sendEmail(
  env: EmailEnv,
  params: SendEmailParams,
): Promise<SendEmailResult> {
  const transport = mailTransport(env);
  if (transport === 'apps-script') return sendViaAppsScript(env, params);
  if (transport === 'misconfigured') {
    throw new EmailError(
      env.MAIL_APPS_SCRIPT_URL ? 'MAIL_APPS_SCRIPT_SECRET not configured' : 'MAIL_APPS_SCRIPT_URL not configured',
      500,
      null,
    );
  }
  if (!env.TRIPLINE_API_URL) {
    throw new EmailError('TRIPLINE_API_URL not configured', 500, null);
  }
  if (!env.TRIPLINE_API_SECRET && !env.AGENT_SIGNING_KEY_MAIL) {
    throw new EmailError('TRIPLINE_API_SECRET not configured', 500, null);
  }
  // v2.33.99 security: SSRF / config-tamper guard — reject 非 Tailscale funnel
  // URL，避免 attacker 改 TRIPLINE_API_URL 後 TRIPLINE_API_SECRET 跟著洩漏。
  // inline check (避 dynamic import 在 worker runtime 行為差異)
  try {
    const parsed = new URL(env.TRIPLINE_API_URL);
    const host = parsed.hostname;
    const httpsOk = parsed.protocol === 'https:';
    const devOk = parsed.protocol === 'http:'
      && (host === 'localhost' || host === 'host.docker.internal' || host === '127.0.0.1');
    const hostOk = host.endsWith('.ts.net')
      || host === 'localhost' || host === 'host.docker.internal' || host === '127.0.0.1';
    if (!(httpsOk || devOk) || !hostOk) {
      throw new Error(`host ${host} 不在 allowlist`);
    }
  } catch (err) {
    throw new EmailError(`TRIPLINE_API_URL invalid: ${(err as Error).message}`, 500, null);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MAILER_TIMEOUT_MS);

  let res: Response;
  try {
    const url = `${env.TRIPLINE_API_URL}/internal/mail/send`;
    const body = JSON.stringify({
      to: params.to,
      subject: params.subject,
      html: params.html,
      ...(params.text ? { text: params.text } : {}),
      ...(params.template ? { template: params.template } : {}),
    });
    res = await fetch(url, {
      method: 'POST',
      headers: { ...(await agentAuthHeaders(env, 'mail', { url, body })), 'Content-Type': 'application/json' },
      body,
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const msg = err instanceof Error ? err.message : String(err);
    throw new EmailError(`Mailer fetch failed: ${msg}`, 0, null);
  }
  clearTimeout(timer);

  let respBody: unknown = null;
  try {
    respBody = await res.json();
  } catch {
    /* non-json response — keep null */
  }

  if (!res.ok) {
    const errMsg = (respBody as Record<string, unknown> | null)?.error;
    throw new EmailError(
      `Mailer responded ${res.status}${typeof errMsg === 'string' ? `: ${errMsg}` : ''}`,
      res.status,
      respBody,
    );
  }

  const id = (respBody as Record<string, unknown> | null)?.messageId;
  const elapsed = (respBody as Record<string, unknown> | null)?.elapsed;
  if (typeof id !== 'string') {
    throw new EmailError('Mailer response missing messageId', res.status, respBody);
  }
  return { ok: true, id, elapsed: typeof elapsed === 'number' ? elapsed : 0 };
}
