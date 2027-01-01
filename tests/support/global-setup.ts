/** 整輪測試只跑一次 migrations，做成快照檔給每個 worker 的 createD1() 還原。 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TestProject } from 'vitest/node';
import { saveSnapshot, type SavedSnapshot } from './migrated-snapshot';

declare module 'vitest' {
  export interface ProvidedContext { migratedSnapshot: SavedSnapshot }
}

export default function setup(project: TestProject): () => void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tripline-test-db-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    project.provide('migratedSnapshot', saveSnapshot(path.join(dir, 'migrated.sqlite')));
  } catch (e) {
    cleanup(); // 拋錯時 vitest 拿不到 teardown
    throw e;
  }
  return cleanup;
}
