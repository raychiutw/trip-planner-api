/**
 * Email service — 經 Google Apps Script Web App 寄信（#1861、#1865，ADR-0018）。
 *
 * 舊路徑（fetch mac mini agent 的 /internal/mail/send，Gmail SMTP over Tailscale Funnel）已於 #1865 移除，
 * agent 不再接受任何外部連線。
 *
 * Behaviour:
 *   - sync await Apps Script 寄完才回（user 點 → 等 1-3s → 看到結果）
 *   - 任何失敗（env 缺 / fetch 失敗 / Apps Script 回 error）→ throw EmailError
 *   - oauth/permissions endpoint catch EmailError → audit + telegram + 500
 *     誠實顯示「寄送失敗，請稍後再試」(Q7 全 endpoint 不豁免)
 *
 * Required env（兩個必須一起設；都沒設 = 寄信未設定；只設一個 = 設定錯誤）：
 *   MAIL_APPS_SCRIPT_URL    — Apps Script Web App 網址（僅允許 https://script.google.com）
 *   MAIL_APPS_SCRIPT_SECRET — 共用密鑰（放在請求內容，見 apps-script/mail/README.md）
 */

export interface EmailEnv {
  /**
   * Google Apps Script Web App 網址與共用密鑰（#1861，ADR-0018）。
   * 兩個都設 → 寄信走 Apps Script；都沒設 → 未設定；只設一個 → 設定錯誤（warn）。
   */
  MAIL_APPS_SCRIPT_URL?: string;
  MAIL_APPS_SCRIPT_SECRET?: string;
}

export interface SendEmailParams {
  to: string;
  subject: string;
  html: string;
  text?: string;
  template?: string;     // 給 Apps Script 記錄用，例 'verification' | 'forgot-password' | 'reset-password' | 'invitation'
}

export interface SendEmailResult {
  ok: true;
  /** 寄信識別碼（Apps Script 未回傳時為 'apps-script'） */
  id: string;
  /** 寄信 latency in ms */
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

const APPS_SCRIPT_TIMEOUT_MS = 30_000; // 冷啟動 + 302 轉址較慢

/**
 * 寄信傳輸的單一切換判斷（sendEmail 與 isEmailConfigured 共用）：
 * 兩個 secret 都設 → apps-script；都沒設 → unconfigured；只設一個 → misconfigured。
 */
function mailTransport(env: EmailEnv): 'apps-script' | 'unconfigured' | 'misconfigured' {
  const hasUrl = Boolean(env.MAIL_APPS_SCRIPT_URL);
  const hasSecret = Boolean(env.MAIL_APPS_SCRIPT_SECRET);
  if (hasUrl && hasSecret) return 'apps-script';
  if (!hasUrl && !hasSecret) return 'unconfigured';
  return 'misconfigured';
}

/** 純判斷、不 log：public-config 每個請求都會呼叫，只設一個 secret 的警告改在 sendEmail 錯誤路徑才出。 */
export function isEmailConfigured(env: EmailEnv): boolean {
  return mailTransport(env) === 'apps-script';
}

/**
 * 單一純 email 檢查（沿用舊 agent mailer-handler 的防濫用規則）：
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
  if (transport === 'unconfigured') {
    throw new EmailError('MAIL_APPS_SCRIPT_URL 與 MAIL_APPS_SCRIPT_SECRET 都未設定', 500, null);
  }
  console.warn('[email] MAIL_APPS_SCRIPT_URL 與 MAIL_APPS_SCRIPT_SECRET 只設了其中一個，兩個必須一起設；寄信停用');
  throw new EmailError(
    env.MAIL_APPS_SCRIPT_URL ? 'MAIL_APPS_SCRIPT_SECRET not configured' : 'MAIL_APPS_SCRIPT_URL not configured',
    500,
    null,
  );
}
