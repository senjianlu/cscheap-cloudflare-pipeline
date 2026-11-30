// TC-02:migrate——空库首次运行、重复运行、会失败的迁移、「已提交、响应丢失」。出站请求走替身(本地 D1)。
import { cpSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { INDEXES, MIGRATIONS_TABLE, TABLE_NAMES } from '../contract/index.ts';
import { DATABASE, type FakeCloudflare, type FakeRequest, openFake, run } from './cloudflare-fake.ts';
import { MIGRATION_PATH } from './d1.ts';
import { cleanup, tempDir } from './repo-fixture.ts';

const ARGS = ['migrate', '--database', DATABASE];
const INIT = '0001_init.sql';

let fake: FakeCloudflare | undefined;

async function emptyDatabase(): Promise<FakeCloudflare> {
  fake = await openFake({ migrate: false });
  return fake;
}

afterEach(async () => {
  await fake?.dispose();
  fake = undefined;
});
afterAll(cleanup);

const isWrite = (request: FakeRequest): boolean => !/^\s*SELECT\b/i.test(request.sql ?? '');
const isMigration = (request: FakeRequest): boolean => (request.sql ?? '').includes('CREATE TABLE channel_pointers');

async function names(db: FakeCloudflare['db'], type: 'table' | 'index'): Promise<string[]> {
  const rows = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = ?1 AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    type,
  );
  return rows.map((row) => row.name);
}

async function recorded(db: FakeCloudflare['db']): Promise<string[]> {
  return (await db.all<{ name: string }>(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY name`)).map((row) => row.name);
}

describe('migrate', () => {
  it('空库首次运行:应用全部迁移,建出契约的表与索引并记下文件名', async () => {
    const { db } = await emptyDatabase();
    expect(await names(db, 'table')).toEqual([]);

    const first = await run('空库首次 migrate', fake!, ARGS);
    expect(first.code).toBe(0);
    expect(await names(db, 'table')).toEqual([...TABLE_NAMES, MIGRATIONS_TABLE].sort());
    expect(await names(db, 'index')).toEqual(expect.arrayContaining(INDEXES.map((index) => index.name)));
    expect(await recorded(db)).toEqual([INIT]);
    const row = await db.first<{ applied_at: string }>(`SELECT applied_at FROM ${MIGRATIONS_TABLE}`);
    expect(row?.applied_at).toBe('2026-03-01T00:00:00.000000000Z');
  });

  it('再运行一次:不发任何写请求,退出 0', async () => {
    await emptyDatabase();
    expect((await run('首次 migrate', fake!, ARGS)).code).toBe(0);
    const before = fake!.requests.length;

    const second = await run('第二次 migrate', fake!, ARGS);
    expect(second.code).toBe(0);
    const requests = fake!.requests.slice(before);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.filter(isWrite)).toEqual([]);
    expect(second.stdout).toContain('新应用 0 个,已应用过 1 个');
  });

  it('会失败的迁移:不留下部分结构与记录,退出 1;之前的迁移保持已应用', async () => {
    const { db } = await emptyDatabase();
    const dir = join(tempDir('migrations-'), 'migrations');
    cpSync(dirname(MIGRATION_PATH), dir, { recursive: true });
    // 第一条语句合法,第二条与已有的表重名:整个请求必须不生效。
    writeFileSync(
      join(dir, '0002_broken.sql'),
      '-- 测试用\nCREATE TABLE half_done (x TEXT) STRICT;\nCREATE TABLE releases (x TEXT) STRICT;\n',
    );

    const result = await run('含失败迁移的 migrate', fake!, ARGS, { migrationsDir: dir });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 migration-failed');
    expect(result.stderr).toContain('0002_broken.sql');
    expect(await names(db, 'table')).not.toContain('half_done');
    expect(await recorded(db)).toEqual([INIT]);

    // 重跑仍然失败在同一处,已应用的迁移不重复执行。
    const before = fake!.requests.length;
    expect((await run('含失败迁移的 migrate(重跑)', fake!, ARGS, { migrationsDir: dir })).code).toBe(1);
    expect(fake!.requests.slice(before).filter(isMigration)).toEqual([]);
  });

  it('迁移已提交、响应丢失:先重查记录,不重复执行建表,退出 0', async () => {
    const { db } = await emptyDatabase();
    let lost = false;
    fake!.fault = (request) => {
      if (!isMigration(request) || lost) return undefined;
      lost = true;
      return { kind: 'lost' };
    };

    const result = await run('migrate(迁移请求响应丢失)', fake!, ARGS);
    expect(result.code).toBe(0);
    expect(lost).toBe(true);
    const migrationRequests = fake!.requests.filter(isMigration);
    expect(migrationRequests).toHaveLength(1);
    // 响应丢失之后的下一个请求是查记录表,而不是重放迁移。
    const next = fake!.requests[(migrationRequests[0]?.index ?? 0) + 1];
    expect(next?.sql).toMatch(/^SELECT/);
    expect(await recorded(db)).toEqual([INIT]);
    expect(await names(db, 'table')).toEqual([...TABLE_NAMES, MIGRATIONS_TABLE].sort());
  });

  it('迁移请求没有到达服务端(网络错误):查不到记录才重试,最终退出 0', async () => {
    const { db } = await emptyDatabase();
    let failed = false;
    fake!.fault = (request) => {
      if (!isMigration(request) || failed) return undefined;
      failed = true;
      return { kind: 'network' };
    };

    const result = await run('migrate(迁移请求网络错误)', fake!, ARGS);
    expect(result.code).toBe(0);
    expect(fake!.requests.filter(isMigration)).toHaveLength(2);
    expect(await recorded(db)).toEqual([INIT]);
  });

  it('迁移已提交、响应体中途断开:不重放迁移,先重查记录,退出 0', async () => {
    const { db } = await emptyDatabase();
    let cut = false;
    fake!.fault = (request) => {
      if (!isMigration(request) || cut) return undefined;
      cut = true;
      return { kind: 'cut' };
    };

    const result = await run('migrate(迁移请求的响应体中断)', fake!, ARGS);
    expect(result.code).toBe(0);
    expect(cut).toBe(true);
    const migrationRequests = fake!.requests.filter(isMigration);
    expect(migrationRequests).toHaveLength(1);
    const next = fake!.requests[(migrationRequests[0]?.index ?? 0) + 1];
    expect(next?.sql).toMatch(/^SELECT/);
    expect(await recorded(db)).toEqual([INIT]);
    expect(await names(db, 'table')).toEqual([...TABLE_NAMES, MIGRATIONS_TABLE].sort());
  });

  it('缺 --database:退出 2', async () => {
    await emptyDatabase();
    const result = await run('migrate 缺 --database', fake!, ['migrate']);
    expect(result.code).toBe(2);
    expect(fake!.requests).toEqual([]);
  });
});
