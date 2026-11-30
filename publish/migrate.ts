// 迁移:把 migrations/ 里尚未应用的 SQL 文件按文件名顺序应用到目标库。
//
// 已应用的文件记在库内的迁移记录表里。每个迁移文件与它的记录写入放在同一个请求(即一个事务)里:
// 要么都生效,要么都不生效。请求结果未知时不直接重放(建表语句不能重复执行),而是先重查记录表。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS_TABLE, normalizeUtc } from '../contract/index.ts';
import {
  type Credentials,
  type D1Client,
  RETRY_DELAYS_MS,
  RejectedError,
  type Runtime,
  UnknownOutcomeError,
  createD1Client,
} from './client.ts';
import { type Log, PublishFailure, inStep } from './failure.ts';

const MIGRATION_FILE_PATTERN = /^[0-9]{4}_[a-z0-9_]+\.sql$/;

/** 随包分发的迁移目录:源码布局在本文件的上一级,构建产物(dist/publish/)在上两级。 */
export function defaultMigrationsDir(): string {
  const candidates = ['../migrations', '../../migrations'].map((relative) =>
    fileURLToPath(new URL(relative, import.meta.url)),
  );
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0] ?? '';
}

export interface MigrateOptions {
  readonly database: string;
  /** 迁移目录;缺省为随包分发的 migrations/。 */
  readonly migrationsDir?: string;
}

export interface MigrateResult {
  readonly applied: string[];
  readonly skipped: string[];
}

/** 去掉整行注释;文件里的语句以分号分隔,原样放进一个请求。 */
function migrationSql(dir: string, name: string): string {
  return readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim()
    .replace(/;$/, '');
}

async function appliedNames(d1: D1Client): Promise<Set<string> | undefined> {
  const exists = await d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1", [
    MIGRATIONS_TABLE,
  ]);
  if (exists.rows.length === 0) return undefined;
  const { rows } = await d1.query<{ name: string }>(`SELECT name FROM ${MIGRATIONS_TABLE}`);
  return new Set(rows.map((row) => row.name));
}

export async function migrate(
  options: MigrateOptions,
  context: { runtime: Runtime; credentials: Credentials; log: Log },
): Promise<MigrateResult> {
  const { runtime, credentials, log } = context;
  const dir = options.migrationsDir ?? defaultMigrationsDir();
  const names = readdirSync(dir)
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort();
  const d1 = createD1Client(runtime, credentials, options.database);

  let applied = await inStep('读取迁移记录', () => appliedNames(d1));
  if (applied === undefined) {
    // 记录表不存在:建表(IF NOT EXISTS,可安全重放)。
    await inStep('创建迁移记录表', () =>
      d1.query(
        `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (name TEXT NOT NULL PRIMARY KEY, applied_at TEXT NOT NULL) STRICT`,
      ),
    );
    applied = new Set();
  }

  const result: MigrateResult = { applied: [], skipped: [] };
  for (const name of names) {
    const step = `迁移 ${name}`;
    if (applied.has(name)) {
      result.skipped.push(name);
      continue;
    }
    const at = normalizeUtc(runtime.now().toISOString()) ?? '';
    // 文件名已由上面的模式限定,时间是定宽写法,都可以安全地写成字面量(多语句请求不带绑定参数)。
    const sql = `${migrationSql(dir, name)};\nINSERT INTO ${MIGRATIONS_TABLE} (name, applied_at) VALUES ('${name}', '${at}')`;

    // 结果未知时不重放请求(建表语句不能重复执行):等一会儿,先查记录表——有记录说明已提交,没有才再试。
    let done = false;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length && !done; attempt += 1) {
      try {
        await d1.query(sql, [], { replay: false });
        done = true;
      } catch (error) {
        if (error instanceof RejectedError) {
          throw new PublishFailure('migration-failed', step, `迁移没有生效:${error.message}`);
        }
        if (!(error instanceof UnknownOutcomeError)) throw error;
        await runtime.sleep(RETRY_DELAYS_MS[attempt] ?? 0);
        const recorded = await inStep(step, () => appliedNames(d1));
        if (recorded?.has(name) === true) done = true;
      }
    }
    if (!done) throw new PublishFailure('incomplete', step, '迁移请求的结果未知且没有查到记录;重跑同一条命令可继续');
    result.applied.push(name);
    log(`[${step}] 已应用`);
  }
  log(`[迁移] 新应用 ${result.applied.length} 个,已应用过 ${result.skipped.length} 个`);
  return result;
}
