// scripts/check-workflow-hygiene.mjs 的測試:基準必須綠、每個違反(含繞過變體)都必須紅。
// 用法:node scripts/tests/workflow-hygiene.test.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-'));
let fail = 0;
const pass = (n) => console.log(`ok   ${n}`);
const bad = (n) => { console.log(`FAIL ${n}`); fail = 1; };

function check(files, { allow } = {}) {
  const dir = fs.mkdtempSync(path.join(work, 'd-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  const args = ['scripts/check-workflow-hygiene.mjs', '--dir', dir];
  if (allow !== undefined) { const f = path.join(dir, '..', `allow-${path.basename(dir)}.txt`); fs.writeFileSync(f, allow); args.push('--allow', f); }
  return spawnSync('node', args, { cwd: root, encoding: 'utf8' }).status;
}
const expectOk = (n, files, o) => (check(files, o) === 0 ? pass(n) : bad(`${n}(預期通過卻失敗)`));
const expectFail = (n, files, o) => (check(files, o) !== 0 ? pass(n) : bad(`${n}(預期失敗卻通過)`));

// ---- 真實的 workflow ----
const realDir = path.join(root, '.github/workflows');
const real = Object.fromEntries(fs.readdirSync(realDir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(realDir, f), 'utf8')]));
expectOk('目前所有 workflow 通過', real);

// 對每支真實 workflow 做結構式 mutation(改解析後的物件再輸出,不是改文字)
const mutations = {
  '|| true': (d, s) => { s.run = `${s.run}\n${'echo x || true'}`; },
  '|| :': (d, s) => { s.run = `${s.run}\necho x || :`; },
  '|| echo': (d, s) => { s.run = `${s.run}\nfalse || echo ignored`; },
  '|| /bin/true': (d, s) => { s.run = `${s.run}\nfalse || /bin/true`; },
  '|| exit 0': (d, s) => { s.run = `${s.run}\nfalse || exit 0`; },
  'set +e': (d, s) => { s.run = `set +e\n${s.run}`; },
  'set +eu': (d, s) => { s.run = `set +eu\n${s.run}`; },
  'step continue-on-error: true': (d, s) => { s['continue-on-error'] = true; },
  'step continue-on-error: false(任何值都不行)': (d, s) => { s['continue-on-error'] = false; },
  'git checkout 換 commit': (d, s) => { s.run = `${s.run}\ngit checkout origin/other`; },
  'git switch': (d, s) => { s.run = `${s.run}\ngit switch other`; },
  'git reset': (d, s) => { s.run = `${s.run}\ngit reset --hard HEAD~1`; },
  'run 內取用 secrets': (d, s) => { s.run = `${s.run}\necho "\${{ secrets.X }}"`; },
  'run 內以 bracket 取用 secrets': (d, s) => { s.run = `${s.run}\necho "\${{ secrets['X'] }}"`; },
};
for (const [file, text] of Object.entries(real)) {
  const doc = YAML.parse(text);
  for (const [job, def] of Object.entries(doc.jobs ?? {})) {
    for (const [name, fn] of Object.entries(mutations)) {
      const d = YAML.parse(text);
      const steps = d.jobs[job].steps ?? [];
      const target = steps.find((s) => typeof s.run === 'string');
      if (!target) continue;
      fn(d, target);
      expectFail(`mutation:${file}/${job} ${name}`, { ...real, [file]: YAML.stringify(d) });
    }
    // job 層與 checkout 的 mutation
    const jobMuts = {
      'job continue-on-error': (j) => { j['continue-on-error'] = true; },
      'job 層 env 放 secrets': (j) => { j.env = { ...(j.env ?? {}), X: '${{ secrets.X }}' }; },
      'job 層 secrets: inherit': (j) => { j.secrets = 'inherit'; },
    };
    for (const [name, fn] of Object.entries(jobMuts)) {
      const d = YAML.parse(text); fn(d.jobs[job]);
      expectFail(`mutation:${file}/${job} ${name}`, { ...real, [file]: YAML.stringify(d) });
    }
    const d = YAML.parse(text);
    const co = (d.jobs[job].steps ?? []).find((s) => /^actions\/checkout@/.test(s.uses ?? ''));
    if (co) {
      co.with = { ...(co.with ?? {}), ref: 'refs/heads/other' };
      expectFail(`mutation:${file}/${job} checkout 指定 ref`, { ...real, [file]: YAML.stringify(d) });
    }
    void def;
  }
  const d = YAML.parse(text); d.env = { X: '${{ secrets.X }}' };
  expectFail(`mutation:${file} 最上層 env 放 secrets`, { ...real, [file]: YAML.stringify(d) });
}

// ---- 合成案例:語法變體與縮排無關 ----
const base = (steps, extra = '') => `name: t\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n${extra}    steps:\n${steps}`;
const co = '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n';
expectOk('合成基準', { 't.yml': base(`${co}      - run: echo hi\n`) });
expectFail('with: { ref: x }(flow 寫法)', { 't.yml': base('      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with: { ref: x }\n') });
expectFail('with 區塊寫法的 ref', { 't.yml': base('      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with:\n          ref: x\n') });
expectFail('with 的 ref 用引號 key', { 't.yml': base('      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with: { "ref": x }\n') });
expectOk('checkout 的 with 沒有 ref(fetch-depth)', { 't.yml': base('      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with: { fetch-depth: 0 }\n') });
expectFail('secrets["X"] 放在 run', { 't.yml': base(`${co}      - run: echo "\${{ secrets["X"] }}"\n`) });
expectFail('secrets.X 放在 step 的 with', { 't.yml': base('      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n        with: { token: "${{ secrets.X }}" }\n') });
expectFail('secrets 放在 if 條件', { 't.yml': base(`${co}      - if: \${{ secrets.X != '' }}\n        run: echo\n`) });
expectOk('secrets 只在 step 層 env', { 't.yml': base(`${co}      - run: echo hi\n        env:\n          X: \${{ secrets["X"] }}\n          Y: \${{ secrets.Y }}\n`) });
expectFail('secrets 在 job 層 env(4 格縮排風格也要擋)', { 't.yml': 'name: t\non: push\njobs:\n    a:\n        runs-on: x\n        env:\n            X: ${{ secrets.X }}\n        steps:\n            - run: echo\n' });
expectFail('4 格縮排的 || true', { 't.yml': 'name: t\non: push\njobs:\n    a:\n        runs-on: x\n        steps:\n            - run: false || true\n' });
expectOk('4 格縮排的乾淨檔', { 't.yml': 'name: t\non: push\njobs:\n    a:\n        runs-on: x\n        steps:\n            - run: echo hi\n' });
expectFail('|| 出現在多行 run 的任一行', { 't.yml': base(`${co}      - run: |\n          echo a\n          [ -f x ] || echo b\n`) });
expectFail('&&／|| 混用的 ||', { 't.yml': base(`${co}      - run: a && b || c\n`) });
expectOk('GitHub 表達式 if 內的 || 不算 shell(只看 run)', { 't.yml': base(`${co}      - if: \${{ a || b }}\n        run: echo\n`) });
expectOk('註解行裡的 || 不算', { 't.yml': base(`${co}      - run: |\n          # a || b\n          echo\n`) });
expectFail('set +o errexit', { 't.yml': base(`${co}      - run: set +o errexit\n`) });
expectFail('git checkout', { 't.yml': base(`${co}      - run: git checkout other\n`) });
expectOk('文字裡的 checkout(非 git 指令)不算', { 't.yml': base(`${co}      - run: echo "checkout done"\n`) });
expectFail('reusable job 的 secrets: inherit', { 't.yml': 'name: t\non: push\njobs:\n  a:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n' });
expectFail('continue-on-error 用表達式', { 't.yml': base(`${co}      - run: echo\n        continue-on-error: \${{ true }}\n`) });

// ---- Cloudflare 憑證:只給 wrangler step,且要成套 ----
const cf = '          CLOUDFLARE_API_TOKEN: ${{ secrets.T }}\n          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.A }}\n';
expectOk('wrangler step 有成套憑證', { 't.yml': base(`${co}      - run: npx wrangler deploy\n        env:\n${cf}`) });
expectFail('wrangler step 沒有憑證', { 't.yml': base(`${co}      - run: npx wrangler deploy\n`) });
expectFail('wrangler step 只有 token', { 't.yml': base(`${co}      - run: npx wrangler deploy\n        env:\n          CLOUDFLARE_API_TOKEN: \${{ secrets.T }}\n`) });
expectFail('非 wrangler step 拿到憑證', { 't.yml': base(`${co}      - run: npm ci\n        env:\n${cf}`) });
expectFail('job 層 env 放 CLOUDFLARE_*(寫死值也不行)', { 't.yml': base(`${co}      - run: echo\n`, '    env:\n      CLOUDFLARE_API_TOKEN: x\n') });

// ---- 允許清單:完整行比對、該行只能一個 ||、理由不可空 ----
const orFile = { 't.yml': base(`${co}      - run: |\n          curl -s x || echo probe-failed\n`) };
expectFail('沒登記的 || 不放行', orFile, { allow: '' });
expectOk('登記(檔名、完整行、理由)放行', orFile, { allow: 't.yml\tcurl -s x || echo probe-failed\t探測用,失敗本來就預期\n' });
expectFail('沒寫理由不放行', orFile, { allow: 't.yml\tcurl -s x || echo probe-failed\t\n' });
expectFail('只比對部分行不放行', orFile, { allow: 't.yml\tcurl -s x ||\t理由\n' });
expectFail('別的檔名的登記不放行', orFile, { allow: 'other.yml\tcurl -s x || echo probe-failed\t理由\n' });
expectFail('同一行有兩個 || 即使登記也不放行', { 't.yml': base(`${co}      - run: a || b || c\n`) }, { allow: 't.yml\ta || b || c\t理由\n' });
expectFail('set +e 不能用允許清單放行', { 't.yml': base(`${co}      - run: set +e\n`) }, { allow: 't.yml\tset +e\t理由\n' });
const realAllow = fs.readFileSync(path.join(root, 'scripts/workflow-hygiene-allow.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
if (realAllow.length === 0) pass('正式的允許清單目前是空的(沒有任何例外)'); else bad('正式的允許清單應為空');

fs.rmSync(work, { recursive: true, force: true });
process.exit(fail);
