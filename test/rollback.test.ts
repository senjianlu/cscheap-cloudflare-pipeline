// TC-08:回滚——只改指针;重复回滚同一目标;三种不合格目标与无指针的情况。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DATABASE,
  type FakeCloudflare,
  openFake,
  pointerOf,
  publishArgs,
  releaseStatus,
  run,
  snapshot,
} from './cloudflare-fake.ts';
import { type BuiltSample, buildA, buildB } from './publish-fixture.ts';
import { VALID_REPO, build, cleanup, readManifest, variant } from './repo-fixture.ts';

let fake: FakeCloudflare;
let a: BuiltSample;
let b: BuiltSample;

const at = (minute: number) => ({ now: () => new Date(Date.UTC(2026, 2, 1, 0, minute, 0)) });
const rollbackArgs = (...extra: string[]): string[] => [
  'rollback',
  '--database',
  DATABASE,
  '--source',
  'example',
  '--channel',
  'production',
  ...extra,
];

beforeAll(async () => {
  fake = await openFake();
  a = await buildA();
  b = await buildB();
  expect((await run('发布 A', fake, publishArgs(a.dir), at(1))).code).toBe(0);
  expect((await run('发布 B', fake, publishArgs(b.dir), at(2))).code).toBe(0);
});

afterAll(async () => {
  await fake.dispose();
  cleanup();
});

describe('rollback', () => {
  it('不带 --to:指针指回 A,previous_release 为 B;只改指针', async () => {
    const before = await snapshot(fake);
    const result = await run('rollback(不带 --to)', fake, rollbackArgs(), at(3));
    expect(result.code).toBe(0);
    expect(await pointerOf(fake)).toEqual({
      current_release: a.manifest.releaseId,
      previous_release: b.manifest.releaseId,
      activated_at: '2026-03-01T00:03:00.000000000Z',
    });
    const after = await snapshot(fake);
    const tables = (value: Record<string, unknown>): Record<string, unknown> => {
      const { channel_pointers: _pointers, ...rest } = value['tables'] as Record<string, unknown>;
      return rest;
    };
    expect(tables(after)).toEqual(tables(before));
    expect(after['objects']).toEqual(before['objects']);
  });

  it('再回滚一次同一目标:退出 0,指针三列不变', async () => {
    const pointer = await pointerOf(fake);
    const result = await run('rollback --to A(重复)', fake, rollbackArgs('--to', a.manifest.releaseId), at(4));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('原本就指向');
    expect(await pointerOf(fake)).toEqual(pointer);
  });

  it('--to 指向仍为 writing 的版本:退出 1,指针不变', async () => {
    // 另一个版本只写到一半:在它置就绪之前让请求被拒。
    const repo = variant((edit) => edit.replace('content/blog/hello-world/en.mdx', 'Intro paragraph', 'Third intro'));
    const built = await build('第三个版本包 C', repo.dir);
    const c = readManifest(built.out);
    fake.fault = (request) =>
      (request.sql ?? '').startsWith('UPDATE releases SET assets_verified')
        ? { kind: 'status', status: 400 }
        : undefined;
    expect((await run('发布 C(中途被拒)', fake, publishArgs(built.out), at(5))).code).toBe(1);
    fake.fault = undefined;
    expect(await releaseStatus(fake, c.releaseId)).toBe('writing');

    const pointer = await pointerOf(fake);
    const result = await run('rollback --to <writing 的版本>', fake, rollbackArgs('--to', c.releaseId), at(6));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 target-invalid');
    expect(await pointerOf(fake)).toEqual(pointer);
  });

  it('--to 指向别的频道的版本:退出 1,指针不变', async () => {
    const built = await build('preview 频道的版本包', VALID_REPO, {
      channel: 'preview',
    });
    const preview = readManifest(built.out);
    expect((await run('发布 preview 频道的版本', fake, publishArgs(built.out), at(7))).code).toBe(0);
    expect(await releaseStatus(fake, preview.releaseId)).toBe('ready');

    const pointer = await pointerOf(fake);
    const result = await run('rollback --to <别的频道的版本>', fake, rollbackArgs('--to', preview.releaseId), at(8));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 target-invalid');
    expect(await pointerOf(fake)).toEqual(pointer);
    // preview 频道自己的指针不受影响。
    expect((await pointerOf(fake, 'example', 'preview'))?.current_release).toBe(preview.releaseId);
  });

  it('--to 指向不存在的版本:退出 1,指针不变', async () => {
    const pointer = await pointerOf(fake);
    const result = await run('rollback --to <不存在的版本>', fake, rollbackArgs('--to', 'f'.repeat(64)), at(9));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 target-invalid');
    expect(await pointerOf(fake)).toEqual(pointer);
  });

  it('从未激活过的频道:退出 1,不产生指针', async () => {
    const result = await run(
      'rollback(从未激活过的频道)',
      fake,
      ['rollback', '--database', DATABASE, '--source', 'example', '--channel', 'staging'],
      at(10),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 no-pointer');
    expect(await pointerOf(fake, 'example', 'staging')).toBeNull();
  });

  it('首次激活之后没有上一个版本:不带 --to 退出 1,指针不变', async () => {
    const pointer = await pointerOf(fake, 'example', 'preview');
    expect(pointer?.previous_release).toBeNull();
    const result = await run(
      'rollback(没有上一个版本)',
      fake,
      ['rollback', '--database', DATABASE, '--source', 'example', '--channel', 'preview'],
      at(11),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 no-target');
    expect(await pointerOf(fake, 'example', 'preview')).toEqual(pointer);
  });

  it('用法错误:缺 --source、--to 不是 releaseId → 退出 2,不发请求', async () => {
    const before = fake.requests.length;
    expect(
      (await run('rollback 缺 --source', fake, ['rollback', '--database', DATABASE, '--channel', 'production'])).code,
    ).toBe(2);
    expect((await run('rollback --to 非法', fake, rollbackArgs('--to', 'abc'))).code).toBe(2);
    expect(fake.requests.length).toBe(before);
  });
});

// 评审 R-01 / T-01:默认回滚的目标在运行时解析;结果无法确认时,恢复指引必须带上这个已解析的目标。
describe('rollback:结果无法确认时的恢复指引', () => {
  const SWITCH = 'UPDATE channel_pointers';

  async function publishBoth(): Promise<void> {
    await fake.reset();
    expect((await run('发布 A', fake, publishArgs(a.dir), at(1))).code).toBe(0);
    expect((await run('发布 B', fake, publishArgs(b.dir), at(2))).code).toBe(0);
  }

  it('默认回滚已提交而回读失败:提示带 --to <已解析的目标>;按提示重跑后指针仍指向原目标', async () => {
    await publishBoth();
    let down = false;
    fake.fault = (request) => {
      if (down) return { kind: 'network' };
      if (!(request.sql ?? '').startsWith(SWITCH)) return undefined;
      down = true;
      return { kind: 'lost' };
    };

    const result = await run('rollback(不带 --to;切换已提交,回读失败)', fake, rollbackArgs(), at(3));
    expect(down).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 outcome-unknown');
    expect(result.stderr).toContain('无法确认');
    // 恢复指引是一条带显式目标的命令,目标是本次解析出的 A;不让用户「重跑同一条命令」。
    expect(result.stderr).toContain(`--source example --channel production --to ${a.manifest.releaseId}`);
    expect(result.stderr).not.toContain('重跑同一条命令');
    expect(result.stderr).not.toContain(b.manifest.releaseId);

    // 切换其实已经生效:指针指向 A,上一个版本是 B。
    fake.fault = undefined;
    const switched = await pointerOf(fake);
    expect(switched).toEqual({
      current_release: a.manifest.releaseId,
      previous_release: b.manifest.releaseId,
      activated_at: '2026-03-01T00:03:00.000000000Z',
    });

    // 按提示重跑(显式 --to A):幂等成功,指针三列不变,没有反向切换。
    const rerun = await run('rollback --to A(按恢复指引重跑)', fake, rollbackArgs('--to', a.manifest.releaseId), at(4));
    expect(rerun.code).toBe(0);
    expect(rerun.stdout).toContain('原本就指向');
    expect(await pointerOf(fake)).toEqual(switched);
  });

  it('对照:此时若重跑不带 --to 的命令,默认目标已变成刚撤下的 B(所以提示不能让用户这样做)', async () => {
    // 接着上一条的状态:指针 A,上一个版本 B。
    expect((await pointerOf(fake))?.previous_release).toBe(b.manifest.releaseId);
    const result = await run('rollback(不带 --to,对照)', fake, rollbackArgs(), at(5));
    expect(result.code).toBe(0);
    expect((await pointerOf(fake))?.current_release).toBe(b.manifest.releaseId);
  });

  it('切换请求没有到达服务端、回读也失败:同样给出带 --to 的指引;按指引重跑完成回滚', async () => {
    await publishBoth();
    let down = false;
    fake.fault = (request) => {
      if ((request.sql ?? '').startsWith(SWITCH)) down = true;
      return down ? { kind: 'network' } : undefined;
    };
    const result = await run('rollback(不带 --to;切换与回读都失败)', fake, rollbackArgs(), at(3));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 outcome-unknown');
    expect(result.stderr).toContain(`--to ${a.manifest.releaseId}`);
    expect((await pointerOf(fake))?.current_release).toBe(b.manifest.releaseId);

    fake.fault = undefined;
    const rerun = await run('rollback --to A(按恢复指引重跑)', fake, rollbackArgs('--to', a.manifest.releaseId), at(4));
    expect(rerun.code).toBe(0);
    expect(await pointerOf(fake)).toMatchObject({
      current_release: a.manifest.releaseId,
      previous_release: b.manifest.releaseId,
    });
  });

  it('切换请求结果未知、回读成功且指针未动:incomplete,指引同样带 --to', async () => {
    await publishBoth();
    fake.fault = (request) => ((request.sql ?? '').startsWith(SWITCH) ? { kind: 'network' } : undefined);
    const result = await run('rollback(不带 --to;切换请求一直失败)', fake, rollbackArgs(), at(3));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 incomplete');
    expect(result.stderr).toContain(`--to ${a.manifest.releaseId}`);
    expect((await pointerOf(fake))?.current_release).toBe(b.manifest.releaseId);
  });
});
