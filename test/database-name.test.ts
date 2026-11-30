// --database 接受库名(0.2.0):形如 UUID 的值按库标识原样使用;其余按库名经列库接口解析出唯一的同名库。
// 传库名与传库标识都发布成功且请求发往同一个库;不存在的库名与重名的库名退出 2,不发任何写请求。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DATABASE,
  DATABASE_NAME,
  type FakeCloudflare,
  type FakeRequest,
  openFake,
  pointerOf,
  publishArgs,
  run,
  snapshot,
} from './cloudflare-fake.ts';
import { type BuiltSample, buildA } from './publish-fixture.ts';
import { cleanup } from './repo-fixture.ts';

let fake: FakeCloudflare;
let sample: BuiltSample;

beforeAll(async () => {
  fake = await openFake();
  sample = await buildA();
});
beforeEach(() => fake.reset());
afterAll(async () => {
  await fake.dispose();
  cleanup();
});

const withDatabase = (database: string): string[] =>
  publishArgs(sample.dir).map((arg, index, args) => (args[index - 1] === '--database' ? database : arg));

const isList = (request: FakeRequest): boolean => request.listName !== undefined;
const isWrite = (request: FakeRequest): boolean =>
  (request.service === 'd1' && !isList(request)) || (request.service === 'r2' && request.method === 'PUT');
/** 发出的 D1 查询所指向的库(去重)。 */
const queriedDatabases = (): string[] => [
  ...new Set(fake.requests.filter((request) => request.sql !== undefined).map((request) => request.database ?? '')),
];

describe('传库名与传库标识', () => {
  it('传库名:先列库解析,再发布成功;D1 查询都发往该库,日志里没有库标识', async () => {
    const result = await run('publish --database <库名>', fake, withDatabase(DATABASE_NAME));
    expect(result.code).toBe(0);
    expect(fake.requests.filter(isList).map((request) => request.listName)).toEqual([DATABASE_NAME]);
    expect(fake.requests[0] !== undefined && isList(fake.requests[0])).toBe(true);
    expect(queriedDatabases()).toEqual([DATABASE]);
    expect(result.stdout).toContain('[解析库名] 已找到同名的库');
    expect(result.stdout + result.stderr).not.toContain(DATABASE);
    expect((await pointerOf(fake))?.current_release).toBe(sample.manifest.releaseId);
  });

  it('传库标识:不列库,发布成功;请求发往同一个库,结果与传库名相同', async () => {
    expect((await run('publish --database <库名>(基准)', fake, withDatabase(DATABASE_NAME))).code).toBe(0);
    const byName = await snapshot(fake);
    await fake.reset();

    const result = await run('publish --database <库标识>', fake, withDatabase(DATABASE));
    expect(result.code).toBe(0);
    expect(fake.requests.filter(isList)).toEqual([]);
    expect(result.stdout).not.toContain('[解析库名]');
    expect(queriedDatabases()).toEqual([DATABASE]);
    expect(await snapshot(fake)).toEqual(byName);
  });

  it('大写的库标识同样按标识使用(不列库)', async () => {
    const result = await run('publish --database <大写的库标识>', fake, withDatabase(DATABASE.toUpperCase()));
    expect(fake.requests.filter(isList)).toEqual([]);
    expect(queriedDatabases()).toEqual([DATABASE.toUpperCase()]);
    // 替身只认小写的标识;这里只核对命令行没有把它当作库名。
    expect(result.code).toBe(1);
  });

  it('接口按名字的查询是子串匹配时,只取名字完全相同的那个库', async () => {
    fake.databases.push({ uuid: '00000000-0000-4000-8000-0000000000aa', name: `${DATABASE_NAME}-old` });
    const result = await run('publish --database <库名>(另有名字以它开头的库)', fake, withDatabase(DATABASE_NAME));
    expect(result.code).toBe(0);
    expect(queriedDatabases()).toEqual([DATABASE]);
  });
});

describe('解析不出唯一的库', () => {
  it('不存在的库名:退出 2,不发任何写请求', async () => {
    const result = await run('publish --database <不存在的库名>', fake, withDatabase('no-such-database'));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('按库名找不到 D1 库');
    expect(fake.requests.filter(isWrite)).toEqual([]);
    expect(fake.requests.every(isList)).toBe(true);
  });

  it('接口返回两个同名库:退出 2,不发任何写请求', async () => {
    fake.databases.push({ uuid: '00000000-0000-4000-8000-0000000000bb', name: DATABASE_NAME });
    const result = await run('publish --database <重名的库名>', fake, withDatabase(DATABASE_NAME));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('有 2 个同名的 D1 库,请改用库标识');
    expect(fake.requests.filter(isWrite)).toEqual([]);
    expect(fake.requests.every(isList)).toBe(true);
  });

  it('列库被接口拒绝(HTTP 403):按发布侧的失败处理,退出 1,不发任何写请求', async () => {
    fake.fault = (request) => (isList(request) ? { kind: 'status', status: 403 } : undefined);
    const result = await run('publish --database <库名>(列库被拒)', fake, withDatabase(DATABASE_NAME));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 rejected,停在步骤「解析库名」');
    expect(fake.requests.filter(isWrite)).toEqual([]);
  });
});

describe('migrate 与 rollback 同样接受库名', () => {
  it('migrate --database <库名>:对尚未建表的库退出 0,查询发往该库', async () => {
    const bare = await openFake({ migrate: false });
    try {
      const result = await run('migrate --database <库名>(空库)', bare, ['migrate', '--database', DATABASE_NAME]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('新应用 1 个');
      const databases = new Set(bare.requests.filter((request) => request.sql !== undefined).map((r) => r.database));
      expect([...databases]).toEqual([DATABASE]);
    } finally {
      await bare.dispose();
    }
  });

  it('rollback --database <库名>:解析后按回滚的规则判定(只发布过一个版本 → no-target)', async () => {
    expect((await run('publish --database <库标识>', fake, withDatabase(DATABASE))).code).toBe(0);
    const result = await run('rollback --database <库名>', fake, [
      'rollback',
      '--database',
      DATABASE_NAME,
      '--source',
      'example',
      '--channel',
      'production',
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 no-target');
    expect(queriedDatabases()).toEqual([DATABASE]);
  });

  it.each([
    ['migrate', ['migrate', '--database', 'no-such-database']],
    ['rollback', ['rollback', '--database', 'no-such-database', '--source', 'example', '--channel', 'production']],
  ])('%s 传不存在的库名:退出 2,只发了列库请求', async (_name, args) => {
    const result = await run(`${_name} --database <不存在的库名>`, fake, args);
    expect(result.code).toBe(2);
    expect(fake.requests.every(isList)).toBe(true);
  });
});
