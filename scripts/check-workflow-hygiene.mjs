// workflow 共通的結構式不變式(解析 YAML 後檢查,不靠縮排或 pattern 黑名單):
//   1. 不容錯:run 內任何 `||` 一律禁止(只有允許清單逐條放行:完整行比對、該行只能有一個 `||`、要有理由);
//      `set +e`／`set +o errexit` 禁止;`continue-on-error`(任何值)禁止。
//   2. 機密範圍:`secrets` 只能出現在「步驟層 env 的值」;job 的 `secrets:`(含 inherit)禁止。
//   3. Re-run／dispatch 一律跑觸發它的那個 commit:checkout 的 `with` 不得有 `ref`;run 內不得 git checkout／switch／reset。
//   4. Cloudflare 憑證只給執行 wrangler 的那個步驟(且成套):不得出現在最上層或 job 層 env。
// 用法:node scripts/check-workflow-hygiene.mjs [--dir 資料夾 | 檔案...] [--allow 允許清單]
// 允許清單(預設 scripts/workflow-hygiene-allow.txt)每行:檔名<TAB>run 內該行(去掉前後空白)<TAB>理由。
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

const args = process.argv.slice(2);
let dir = '.github/workflows';
let allowPath = 'scripts/workflow-hygiene-allow.txt';
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dir') dir = args[++i];
  else if (args[i] === '--allow') allowPath = args[++i];
  else files.push(args[i]);
}
if (files.length === 0) {
  for (const f of fs.readdirSync(dir).sort()) if (/\.ya?ml$/.test(f)) files.push(path.join(dir, f));
}
if (files.length === 0) { console.error(`${dir} 沒有任何 workflow`); process.exit(1); }

const allowed = new Set();
if (fs.existsSync(allowPath)) {
  for (const row of fs.readFileSync(allowPath, 'utf8').split('\n')) {
    if (!row || row.startsWith('#')) continue;
    const [file, line, reason] = row.split('\t');
    if (file && line && reason && reason.trim()) allowed.add(`${file}\t${line}`);
  }
}

let bad = 0;
const report = (file, where, msg) => { console.error(`${file}: ${where}: ${msg}`); bad = 1; };
const SECRETS = /\bsecrets\s*(\.|\[)/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** shell 內容:去掉整行註解與前後空白,逐行。 */
const shellLines = (run) => run.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

for (const file of files) {
  const base = path.basename(file);
  let doc;
  try { doc = YAML.parse(fs.readFileSync(file, 'utf8')); } catch (e) { report(file, '解析', `YAML 讀不懂:${e.message}`); continue; }
  if (!isObj(doc)) { report(file, '解析', '不是 workflow'); continue; }

  // 2. secrets 只能在 jobs.<j>.steps[<i>].env.<k> 的值
  const walk = (node, p) => {
    if (typeof node === 'string') {
      if (SECRETS.test(node) && !/^jobs\.[^.]+\.steps\.\d+\.env\.[^.]+$/.test(p)) report(file, p, `secrets 只能放在步驟層 env 的值(這裡是 ${p})`);
    } else if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${p}.${i}`));
    else if (isObj(node)) for (const [k, v] of Object.entries(node)) walk(v, p ? `${p}.${k}` : k);
  };
  walk(doc, '');

  if (isObj(doc.env)) for (const k of Object.keys(doc.env)) if (/^CLOUDFLARE_/.test(k)) report(file, `env.${k}`, 'Cloudflare 憑證不得放最上層 env');

  for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
    const jp = `jobs.${jobName}`;
    if (!isObj(job)) continue;
    if ('continue-on-error' in job) report(file, jp, 'continue-on-error(任何值)禁止');
    if ('secrets' in job) report(file, jp, 'job 的 secrets:(含 inherit)禁止;機密只能放步驟層 env');
    if (isObj(job.env)) for (const k of Object.keys(job.env)) if (/^CLOUDFLARE_/.test(k)) report(file, `${jp}.env.${k}`, 'Cloudflare 憑證不得放 job 層 env(只給執行 wrangler 的那一步)');
    (Array.isArray(job.steps) ? job.steps : []).forEach((step, i) => {
      const sp = `${jp}.steps.${i}`;
      if (!isObj(step)) return;
      if ('continue-on-error' in step) report(file, sp, 'continue-on-error(任何值)禁止');
      if (typeof step.uses === 'string' && /^actions\/checkout@/i.test(step.uses) && isObj(step.with) && 'ref' in step.with) {
        report(file, sp, 'checkout 不得指定 ref(一律用觸發的 github.sha)');
      }
      const run = typeof step.run === 'string' ? step.run : '';
      const lines = shellLines(run);
      for (const line of lines) {
        if (/\bset\s+(-\S+\s+)*\+\S*e/.test(line) || /\bset\s+(-\S+\s+)*\+o\s+errexit/.test(line)) report(file, sp, `set +e／errexit 關閉禁止:${line}`);
        if (/\bgit\s+(-\S+\s+)*(checkout|switch|reset)\b/.test(line)) report(file, sp, `run 內不得切換 commit(git checkout／switch／reset):${line}`);
        const n = line.split('||').length - 1;
        if (n > 0 && !(n === 1 && allowed.has(`${base}\t${line}`))) {
          report(file, sp, n > 1 ? `同一行有 ${n} 個 ||,不可放行:${line}` : `run 內的 || 禁止(除非登記在允許清單,附理由):${line}`);
        }
      }
      // 4. Cloudflare 憑證只給 wrangler 步驟,且 TOKEN 與 ACCOUNT_ID 成套
      const env = isObj(step.env) ? Object.keys(step.env) : [];
      const hasCf = env.some((k) => /^CLOUDFLARE_/.test(k));
      const isWrangler = lines.some((l) => /(^|[\s;&|(])wrangler\s+[a-z]/.test(l));
      if (hasCf && !isWrangler) report(file, sp, '非 wrangler 步驟拿到 Cloudflare 憑證');
      if (isWrangler && !(env.includes('CLOUDFLARE_API_TOKEN') && env.includes('CLOUDFLARE_ACCOUNT_ID'))) report(file, sp, 'wrangler 步驟要有成套的 CLOUDFLARE_API_TOKEN 與 CLOUDFLARE_ACCOUNT_ID(步驟層 env)');
    });
  }
}
process.exit(bad);
