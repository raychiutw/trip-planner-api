/**
 * sendEmail — Google Apps Script 傳輸（#1861，ADR-0018）
 * 兩個 secret 都設定 → 走 Apps Script；都沒設 → 未設定（舊 agent 路徑已於 #1865 移除）；只設一個 → 設定錯誤。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendEmail, isEmailConfigured, EmailError } from '../../src/lib/email';

const GAS_URL = 'https://script.google.com/macros/s/AKfycbxEXAMPLE/exec';
const env = { MAIL_APPS_SCRIPT_URL: GAS_URL, MAIL_APPS_SCRIPT_SECRET: 'gas-secret' };
const params = { to: 'user@example.com', subject: '驗證信', html: '<p>hi</p>' };

function res(body: unknown, init: { status?: number; raw?: string } = {}) {
  const status = init.status ?? 200;
  const text = init.raw ?? JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(JSON.parse(text)),
  };
}

describe('sendEmail (Apps Script)', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

  it('POST 到 Apps Script 網址，密鑰在請求內容、不在 header，且跟隨轉址', async () => {
    const f = vi.fn().mockResolvedValue(res({ ok: true }));
    globalThis.fetch = f as never;
    await sendEmail(env, { ...params, text: 'plain', template: 'verification' });
    const [url, init] = f.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(GAS_URL);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('follow');
    expect(JSON.stringify(init.headers)).not.toContain('gas-secret');
    expect(JSON.parse(init.body as string)).toEqual({
      secret: 'gas-secret', to: 'user@example.com', subject: '驗證信',
      html: '<p>hi</p>', text: 'plain', template: 'verification',
    });
  });

  it('成功回 ok + id + elapsed', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(res({ ok: true })) as never;
    const r = await sendEmail(env, params);
    expect(r.ok).toBe(true);
    expect(typeof r.elapsed).toBe('number');
  });

  it('Apps Script 回 {ok:false,error}（即使 HTTP 200）→ EmailError', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(res({ ok: false, error: 'unauthorized' })) as never;
    await expect(sendEmail(env, params)).rejects.toThrow(EmailError);
    await expect(sendEmail(env, params)).rejects.toThrow(/unauthorized/);
  });

  it('回應不是 JSON（例如 Google 登入頁）→ EmailError', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(res(null, { raw: '<html>Sign in</html>' })) as never;
    await expect(sendEmail(env, params)).rejects.toThrow(EmailError);
  });

  it('HTTP 非 2xx → EmailError 帶 status', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(res({ ok: true }, { status: 500 })) as never;
    await expect(sendEmail(env, params)).rejects.toMatchObject({ status: 500 });
  });

  it('網路失敗 → EmailError', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('boom')) as never;
    await expect(sendEmail(env, params)).rejects.toThrow(/boom/);
  });

  it('網址不是 https://script.google.com → EmailError 且不發出請求（密鑰不外洩）', async () => {
    const f = vi.fn();
    globalThis.fetch = f as never;
    await expect(
      sendEmail({ ...env, MAIL_APPS_SCRIPT_URL: 'https://evil.example.com/exec' }, params),
    ).rejects.toThrow(EmailError);
    expect(f).not.toHaveBeenCalled();
  });

  it('收件人必須是單一純 email（多收件人／顯示名稱／CRLF 都拒絕）', async () => {
    const f = vi.fn();
    globalThis.fetch = f as never;
    for (const to of ['a@b.co, c@d.co', 'N <a@b.co>', 'a@b.co\r\nBcc: x@y.co', 'nope']) {
      await expect(sendEmail(env, { ...params, to })).rejects.toThrow(EmailError);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it('只設定其中一個新 secret → EmailError（不靜默退回舊路徑）', async () => {
    await expect(sendEmail({ MAIL_APPS_SCRIPT_URL: GAS_URL }, params)).rejects.toThrow(/MAIL_APPS_SCRIPT_SECRET/);
    await expect(sendEmail({ MAIL_APPS_SCRIPT_SECRET: 's' }, params)).rejects.toThrow(/MAIL_APPS_SCRIPT_URL/);
  });

  it('兩個 secret 都沒設 → EmailError（未設定），不發出任何請求；舊 agent 設定不再生效', async () => {
    const f = vi.fn();
    globalThis.fetch = f as never;
    await expect(sendEmail({}, params)).rejects.toThrow(/MAIL_APPS_SCRIPT_URL 與 MAIL_APPS_SCRIPT_SECRET 都未設定/);
    const legacy = { TRIPLINE_API_URL: 'https://x.ts.net', TRIPLINE_API_SECRET: 's', AGENT_SIGNING_KEY_MAIL: 'k' };
    await expect(sendEmail(legacy as never, params)).rejects.toThrow(EmailError);
    expect(f).not.toHaveBeenCalled();
  });

  it('isEmailConfigured 認得新的兩個 secret', () => {
    expect(isEmailConfigured(env)).toBe(true);
    expect(isEmailConfigured({})).toBe(false);
    // 舊 agent 路徑已移除：只有舊設定 = 未設定
    expect(isEmailConfigured({ TRIPLINE_API_URL: 'https://x.ts.net', TRIPLINE_API_SECRET: 's' } as never)).toBe(false);
  });

  it('只設一個 secret：isEmailConfigured 回 false 且不 warn（public-config 每個請求都會呼叫）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(isEmailConfigured({ MAIL_APPS_SCRIPT_URL: GAS_URL })).toBe(false);
    expect(isEmailConfigured({ MAIL_APPS_SCRIPT_SECRET: 'topsecret' })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('只設一個 secret：sendEmail 丟 EmailError 並 warn 一次（不印值）；訊息指出缺哪一個', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(sendEmail({ MAIL_APPS_SCRIPT_URL: GAS_URL }, params)).rejects.toThrow(/MAIL_APPS_SCRIPT_SECRET not configured/);
    expect(warn).toHaveBeenCalledTimes(1);
    await expect(sendEmail({ MAIL_APPS_SCRIPT_SECRET: 'topsecret' }, params)).rejects.toThrow(/MAIL_APPS_SCRIPT_URL not configured/);
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('只設了其中一個');
    expect(logged).not.toContain(GAS_URL);
    expect(logged).not.toContain('topsecret');
  });

  it('逾時是 30 秒（不是 10 秒），訊息註明可能已送達', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => {
        init.signal!.addEventListener('abort', () => rej(new Error('aborted')));
      })) as never;
      const p = sendEmail(env, params);
      const caught = p.catch((e) => e);
      await vi.advanceTimersByTimeAsync(10_500);
      let settled = false;
      void caught.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      const err = await caught;
      expect(err).toBeInstanceOf(EmailError);
      expect(err.message).toContain('可能已送達');
    } finally {
      vi.useRealTimers();
    }
  });

  it('成功時 id 取自 Apps Script 回傳的 id', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(res({ ok: true, id: 'uuid-123' })) as never;
    expect((await sendEmail(env, params)).id).toBe('uuid-123');
  });

  it('ok:false 對應 status：quota_exceeded→429、unauthorized→401、其他→502', async () => {
    for (const [error, status] of [['quota_exceeded', 429], ['unauthorized', 401], ['boom', 502]] as const) {
      globalThis.fetch = vi.fn().mockResolvedValue(res({ ok: false, error })) as never;
      await expect(sendEmail(env, params)).rejects.toMatchObject({ status });
    }
  });
});
