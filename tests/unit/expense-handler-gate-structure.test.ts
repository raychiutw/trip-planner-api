import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXPENSE_TABLES } from '../../src/lib/expense-tables';

const SRC_DIR = path.join(__dirname, '../../src');
const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');
const REGISTRY_FILE = path.join(SRC_DIR, 'lib/expense-tables.ts');

const FIRST_SPLIT_ERA_MIGRATION = 113;
// 0119（#1866）重建 trip_health_reports 拿掉 request_id；重建用的暫存表與改名後的表都會被掃到，皆非分帳表。
const NON_EXPENSE_TABLES_SINCE_SPLIT: readonly string[] = ['trip_health_reports_new', 'trip_health_reports'];
const GATE_EXEMPT: Record<string, string> = {
  'routes/handlers/account/index.ts': '帳號刪除（lib/erasure.ts）：刪除自己擁有的行程的分帳列，並取消在別人行程裡的分帳成員對應；不是讀寫某趟行程的帳本',
};

const FORBIDDEN_IN_HANDLER: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brequireTripReadAccess\b/, reason: '已發布行程會放行非成員，改用 requireTripMemberRead' },
  { pattern: /\bhasPermission\b/, reason: '改用 requireTripMemberRead' },
  { pattern: /\bhasWritePermission\b/, reason: '改用 requireTripWrite／requireTripRoleWrite' },
  { pattern: /\btrip_permissions\b/, reason: '不在 handler 內查成員角色' },
  { pattern: /['"`]viewer['"`]/, reason: '不在 handler 內判斷角色，用 requireTripMemberRead 回傳的 canWrite' },
];
const FORBIDDEN_IN_MODULE = FORBIDDEN_IN_HANDLER.slice(0, 3);

type SourceFiles = Map<string, string>;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
}

function tablesCreatedBy(sql: string): string[] {
  const body = stripSqlComments(sql);
  const out: string[] = [];
  for (const m of body.matchAll(/\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)/gi)) out.push(m[1]!.toLowerCase());
  for (const m of body.matchAll(/\bRENAME\s+TO\s+["`[]?(\w+)/gi)) out.push(m[1]!.toLowerCase());
  return out;
}

function migrationTables(migrations: Array<{ name: string; sql: string }>): Array<{ table: string; migration: number }> {
  return migrations.flatMap(({ name, sql }) => {
    const migration = Number(name.slice(0, 4));
    return tablesCreatedBy(sql).map((table) => ({ table, migration }));
  });
}

function registryProblems(
  created: Array<{ table: string; migration: number }>,
  expenseTables: readonly string[],
  nonExpenseTables: readonly string[],
): string[] {
  const out: string[] = [];
  const known = new Set(created.map((c) => c.table));
  for (const { table, migration } of created) {
    if (migration < FIRST_SPLIT_ERA_MIGRATION) continue;
    if (!expenseTables.includes(table) && !nonExpenseTables.includes(table)) {
      out.push(`${table}（migration ${migration}）未分類：分帳表加進 src/lib/expense-tables.ts 的 EXPENSE_TABLES，其他加進 NON_EXPENSE_TABLES_SINCE_SPLIT`);
    }
  }
  for (const table of expenseTables) {
    if (!known.has(table)) out.push(`EXPENSE_TABLES 的 ${table} 沒有任何 migration 建立`);
  }
  return out;
}

function touchesTables(source: string, tables: readonly string[]): string[] {
  return tables.filter((t) =>
    new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+["\`\\[]?${escapeRe(t)}\\b`, 'i').test(source),
  );
}

function localImports(file: string, source: string, files: SourceFiles): string[] {
  const specs = [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]!);
  const dir = path.posix.dirname(file);
  return specs.flatMap((spec) => {
    const base = path.posix.normalize(path.posix.join(dir, spec)).replace(/\.(js|ts)$/, '');
    const hit = [`${base}.ts`, `${base}/index.ts`].find((c) => files.has(c));
    return hit ? [hit] : [];
  });
}

function closure(entry: string, files: SourceFiles): string[] {
  const seen = new Set<string>([entry]);
  const stack = [entry];
  while (stack.length) {
    const f = stack.pop()!;
    for (const dep of localImports(f, files.get(f)!, files)) {
      if (!seen.has(dep)) {
        seen.add(dep);
        stack.push(dep);
      }
    }
  }
  return [...seen];
}

function exportedMethods(source: string): string[] {
  return [...source.matchAll(/export\s+(?:const|async\s+function|function)\s+onRequest(Get|Post|Put|Patch|Delete)\b/g)].map((m) => m[1]!);
}

function findViolations(opts: {
  files: SourceFiles;
  expenseTables: readonly string[];
  exempt?: Record<string, string>;
  skip?: (file: string) => boolean;
}): string[] {
  const { files, expenseTables, exempt = {}, skip = () => false } = opts;
  const out: string[] = [];
  const touching = new Map<string, string[]>();
  for (const [file, source] of files) {
    if (skip(file)) continue;
    const hit = touchesTables(source, expenseTables);
    if (hit.length) touching.set(file, hit);
  }
  for (const [file, tables] of touching) {
    if (exportedMethods(files.get(file)!).length) continue;
    for (const { pattern, reason } of FORBIDDEN_IN_MODULE) {
      if (pattern.test(files.get(file)!)) out.push(`${file}（碰到 ${tables.join('、')}）: ${pattern.source}（${reason}）`);
    }
  }
  for (const [file, tables] of touching) {
    const source = files.get(file)!;
    if (!exportedMethods(source).length && /\b\w+\.(?:get|post|put|patch|delete|on|openapi)\(\s*['"`/]/.test(source)) {
      out.push(`${file}（碰到 ${tables.join('、')}）: 分帳路由要寫成 onRequestXxx handler，不在路由登記處直接查表`);
    }
  }
  for (const [file, source] of files) {
    const methods = exportedMethods(source);
    if (!methods.length || exempt[file]) continue;
    const via = closure(file, files).filter((f) => touching.has(f));
    if (!via.length) continue;
    const why = `經由 ${via.join('、')} 碰到分帳表`;
    for (const { pattern, reason } of FORBIDDEN_IN_HANDLER) {
      if (pattern.test(source)) out.push(`${file}（${why}）: ${pattern.source}（${reason}）`);
    }
    if (methods.includes('Get') && !/\brequireTripMemberRead\(/.test(source)) {
      out.push(`${file}（${why}）: GET 必須用 requireTripMemberRead`);
    }
    if (methods.some((m) => m !== 'Get') && !/\brequireTrip(?:Role)?Write\(/.test(source)) {
      out.push(`${file}（${why}）: 寫入必須用 requireTripWrite／requireTripRoleWrite`);
    }
  }
  return out;
}

function listTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return listTs(full);
    return /\.ts$/.test(e.name) ? [full] : [];
  });
}

function repoSources(): SourceFiles {
  return new Map(listTs(SRC_DIR).map((full) => [path.relative(SRC_DIR, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8')]));
}

function repoMigrations(): Array<{ name: string; sql: string }> {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((n) => /^\d{4}_.*\.sql$/.test(n))
    .map((name) => ({ name, sql: fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8') }));
}

const SPLIT = 'trip_split_fixture';
const sql = (s: string) => `db.prepare(\`${s}\`)`;

describe('分帳表清單（src/lib/expense-tables.ts 是唯一來源）', () => {
  it('從 migration 讀出建立的資料表', () => {
    expect(
      tablesCreatedBy(`-- CREATE TABLE commented_out (x)
CREATE TABLE IF NOT EXISTS "${SPLIT}" (id INTEGER);
CREATE TABLE plain(id INTEGER);
ALTER TABLE old_name RENAME TO renamed;`),
    ).toEqual([SPLIT, 'plain', 'renamed']);
  });

  it('分帳時期之後新建的表沒分類就紅；登記了不存在的表也紅', () => {
    const created = [
      { table: 'trips', migration: 2 },
      { table: SPLIT, migration: FIRST_SPLIT_ERA_MIGRATION },
    ];
    expect(registryProblems(created, [], [])).toHaveLength(1);
    expect(registryProblems(created, [SPLIT], [])).toEqual([]);
    expect(registryProblems(created, [], [SPLIT])).toEqual([]);
    expect(registryProblems(created, [SPLIT, 'typo_table'], [])).toHaveLength(1);
  });

  it('repo 裡每張分帳時期新建的表都已分類，EXPENSE_TABLES 的表都由 migration 建立', () => {
    expect(registryProblems(migrationTables(repoMigrations()), EXPENSE_TABLES, NON_EXPENSE_TABLES_SINCE_SPLIT)).toEqual([]);
  });
});

describe('碰到分帳表的 handler 的權限守門（依資料認定，不看檔名）', () => {
  const check = (files: Record<string, string>, exempt?: Record<string, string>) =>
    findViolations({ files: new Map(Object.entries(files)), expenseTables: [SPLIT], exempt });

  it('任意檔名的 handler 直接查分帳表卻用 requireTripReadAccess → 紅', () => {
    const v = check({
      'routes/handlers/trips/@id/whatever.ts': `export const onRequestGet = async () => {
  await requireTripReadAccess(db, auth, id);
  ${sql(`SELECT * FROM ${SPLIT} WHERE trip_id = ?`)};
};`,
    });
    expect(v.some((s) => s.includes('requireTripReadAccess'))).toBe(true);
    expect(v.some((s) => s.includes('GET 必須用 requireTripMemberRead'))).toBe(true);
  });

  it('經由 import 的資料模組碰到分帳表也算', () => {
    const v = check({
      'routes/handlers/trips/@id/x.ts': `import { load } from '../../../../lib/data/thing';
export const onRequestGet = async () => { await requireTripReadAccess(db, auth, id); return load(db); };`,
      'lib/data/thing.ts': `export { load } from './inner';`,
      'lib/data/inner.ts': `export const load = (db) => ${sql(`SELECT * FROM ${SPLIT}`)};`,
    });
    expect(v.some((s) => s.startsWith('routes/handlers/trips/@id/x.ts') && s.includes('requireTripReadAccess'))).toBe(true);
  });

  it('寫入沒用 requireTripWrite／requireTripRoleWrite、或在 handler 內自行判斷權限 → 紅', () => {
    expect(
      check({
        'routes/handlers/a.ts': `export const onRequestPost = async () => {
  if (!(await hasWritePermission(db, auth, id))) throw new AppError('PERM_DENIED');
  ${sql(`INSERT INTO ${SPLIT} (x) VALUES (?)`)};
};`,
      }),
    ).toHaveLength(2);
    expect(
      check({
        'routes/handlers/b.ts': `export const onRequestPatch = async () => {
  const a = await requireTripMemberRead(db, auth, id);
  if (a.role === 'viewer') throw new AppError('PERM_DENIED');
  ${sql(`UPDATE ${SPLIT} SET x = ?`)};
};`,
      }),
    ).toHaveLength(2);
  });

  it('在路由登記處直接查分帳表（不經 handler）→ 紅', () => {
    expect(
      check({ 'routes/groups/anything.ts': `app.get('/api/trips/:id/x', async (c) => ${sql(`SELECT * FROM ${SPLIT}`)});` }),
    ).toHaveLength(1);
  });

  it('資料模組自己判斷讀寫權限 → 紅', () => {
    expect(
      check({ 'lib/data/m.ts': `export const f = async () => { await hasPermission(db, auth, id); ${sql(`DELETE FROM ${SPLIT}`)}; };` }),
    ).toHaveLength(1);
  });

  it('守規則的 handler、沒碰分帳表的 handler、明列豁免的 handler 不紅', () => {
    expect(
      check({
        'routes/handlers/ok.ts': `export const onRequestGet = async () => { await requireTripMemberRead(db, auth, id); ${sql(`SELECT * FROM ${SPLIT}`)}; };
export const onRequestDelete = async () => { await requireTripRoleWrite(db, auth, id, 'trips:delete'); ${sql(`DELETE FROM ${SPLIT}`)}; };`,
        'routes/handlers/days.ts': `export const onRequestGet = async () => { await requireTripReadAccess(db, auth, id); ${sql('SELECT * FROM trip_days')}; };`,
        'routes/handlers/trips/@id.ts': `export const onRequestDelete = async () => { await hasWritePermission(db, auth, id); ${sql(`DELETE FROM ${SPLIT}`)}; };`,
      }, { 'routes/handlers/trips/@id.ts': '刪除行程時清除分帳列' }),
    ).toEqual([]);
  });

  it('src 裡碰到分帳表的 handler 與模組都守規則', () => {
    const files = repoSources();
    expect([...files.keys()].some((f) => f.startsWith('routes/handlers/'))).toBe(true);
    for (const f of Object.keys(GATE_EXEMPT)) expect(files.has(f)).toBe(true);
    const skip = (f: string) => path.join(SRC_DIR, f) === REGISTRY_FILE;
    expect(findViolations({ files, expenseTables: EXPENSE_TABLES, exempt: GATE_EXEMPT, skip })).toEqual([]);
  });

});

describe('requireTripMemberRead 的共同檢查只維護一份', () => {
  const source = fs.readFileSync(path.join(SRC_DIR, 'lib/permissions.ts'), 'utf8');
  const body = source.slice(source.indexOf('export async function requireTripMemberRead'));
  const fn = body.slice(0, body.indexOf('\n}\n') + 2);

  it('委派 requireTripReadAccess 做共同檢查，不自己重寫', () => {
    expect(fn).toMatch(/\brequireTripReadAccess\(/);
    for (const dup of [/\brestrictTrip\b/, /\bisTripInDelegatedRange\b/, /\bTRIP_READ_SCOPE\b/, /DATA_NOT_FOUND/, /\.prepare\(/]) {
      expect(fn).not.toMatch(dup);
    }
  });
});
