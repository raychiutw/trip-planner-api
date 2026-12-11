/** 0106（#114）：清空明文秘密型 oauth_models 列；其他 model 與已雜湊的列不動，可重複套用。 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createD1 } from './support/d1';
import { tokenId } from './support/oauth-token';

const FILE = path.join(__dirname, '../migrations/0106_clear_plaintext_oauth_tokens.sql');
let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const CLEARED = ['AccessToken', 'RefreshToken', 'AuthorizationCode', 'PasswordReset', 'EmailVerification'];
const KEPT = ['Consent', 'AuthRequest', 'SseTicket', 'DPoPJti', 'Session', 'SigningKey'];

const all = () => (d1.raw.prepare('SELECT name, id FROM oauth_models ORDER BY name, id').all() as Array<{ name: string; id: string }>)
  .map((r) => `${r.name}/${r.id}`);

describe('0106 清空明文 token', () => {
  it('只刪五種秘密型 model 的明文列；其他 model（含 id 碰巧像 token 的）全部保留', () => {
    d1 = createD1({ through: 105 });
    const ins = d1.raw.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES (?, ?, '{}', 9e15)");
    for (const n of [...CLEARED, ...KEPT]) ins.run(n, `plain-${n}`);
    d1.applyMigrationsAfter(105);
    expect(all()).toEqual(KEPT.map((n) => `${n}/plain-${n}`).sort());
  });

  it('已雜湊（h1:）的列不刪：部署後重跑同一段 SQL 不會把新登入的人踢掉', () => {
    d1 = createD1();
    const ins = d1.raw.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES (?, ?, '{}', 9e15)");
    ins.run('AccessToken', tokenId('new'));
    ins.run('RefreshToken', 'window-plain');
    d1.raw.exec(fs.readFileSync(FILE, 'utf8'));
    d1.raw.exec(fs.readFileSync(FILE, 'utf8'));
    expect(all()).toEqual([`AccessToken/${tokenId('new')}`]);
  });
});
