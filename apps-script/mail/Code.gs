/**
 * Tripline 寄信 Web App（#1861，ADR-0018）
 *
 * api 以 POST（內容為 JSON 字串）呼叫；密鑰在請求內容的 secret 欄位
 * （doPost 的事件物件拿不到 request header）。以部署者的 Gmail 身分寄出。
 *
 * 指令碼屬性（專案設定 → 指令碼屬性）：
 *   MAIL_SECRET — 與 api 的 MAIL_APPS_SCRIPT_SECRET 相同
 *
 * 回應一律是 JSON 內容 { ok: true } 或 { ok: false, error }；
 * ContentService 無法設定 HTTP status，呼叫端以 ok 欄位判定成功。
 */

var MAX_BODY_CHARS = 200000; // 防濫用：請求內容上限

function doPost(e) {
  try {
    var raw = e && e.postData && e.postData.contents;
    if (!raw || raw.length > MAX_BODY_CHARS) return reply_({ ok: false, error: 'bad request' });

    var body;
    try { body = JSON.parse(raw); } catch (err) { return reply_({ ok: false, error: 'bad json' }); }

    var expected = PropertiesService.getScriptProperties().getProperty('MAIL_SECRET');
    if (!expected || !safeEqual_(String(body.secret || ''), expected)) {
      return reply_({ ok: false, error: 'unauthorized' });
    }

    if (!body.to || !body.subject || !body.html) {
      return reply_({ ok: false, error: 'missing to/subject/html' });
    }
    // 防濫用（沿用 agent mailer-handler 規則）：只允許單一純 email，
    // 拒絕逗號多收件人、「Name <addr>」、CR/LF header 注入
    if (!isPlainEmail_(body.to)) {
      return reply_({ ok: false, error: 'invalid to: must be a single plain email' });
    }

    // 配額不足就明確回報，api 端會對應成 429
    if (MailApp.getRemainingDailyQuota() < 1) return reply_({ ok: false, error: 'quota_exceeded' });

    var options = { htmlBody: String(body.html), name: 'Tripline' };
    MailApp.sendEmail(body.to, String(body.subject), body.text ? String(body.text) : '', options);
    return reply_({ ok: true, id: Utilities.getUuid(), template: body.template || null });
  } catch (err) {
    return reply_({ ok: false, error: String(err && err.message || err) });
  }
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// 注意：src/lib/email.ts 的 isPlainEmail 是同一份規則的副本（api 端先擋），兩處必須同步修改。
function isPlainEmail_(addr) {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > 254) return false;
  if (/[\r\n,<>";]/.test(addr)) return false;
  return /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/.test(addr);
}

// 定長比較，避免逐字元提早結束洩漏密鑰
function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
