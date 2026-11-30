// TC-04:中断与重跑。五个位置各注入两类故障:
//   确定失败 —— 替身直接拒绝该请求(HTTP 400):命令退出 1、指针未指向该版本,原样重跑后退出 0;
//   响应丢失 —— 替身执行请求后抛网络错误:命令靠重放自行完成,退出 0。
// 两类情况下,最终库与桶的内容都与一次成功的发布完全相同(逐表逐行、逐对象比对)。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DATABASE,
  type Fault,
  type FakeCloudflare,
  type FakeRequest,
  openFake,
  pointerOf,
  publishArgs,
  releaseStatus,
  run,
  snapshot,
} from './cloudflare-fake.ts';
import { type BuiltSample, buildA } from './publish-fixture.ts';
import { cleanup } from './repo-fixture.ts';
import { publishBundle } from '../publish/publish.ts';
import { PublishFailure } from '../publish/failure.ts';

let fake: FakeCloudflare;
let sample: BuiltSample;
let reference: Record<string, unknown>;

beforeAll(async () => {
  fake = await openFake();
  sample = await buildA();
  expect((await run('基准:一次成功的发布', fake, publishArgs(sample.dir))).code).toBe(0);
  reference = await snapshot(fake);
  await fake.reset();
});

afterAll(async () => {
  await fake.dispose();
  cleanup();
});

const sqlStarts = (request: FakeRequest, prefix: string): boolean => (request.sql ?? '').startsWith(prefix);

/** 五个位置:[名称, 匹配的请求, 命中第几个(从 1 起)]。分批上限取每批 1 行,使每张表都有多批。 */
const POSITIONS: [string, (request: FakeRequest) => boolean, number][] = [
  [
    '上传资源中途',
    (request) => request.service === 'r2' && request.method === 'PUT' && (request.key ?? '').startsWith('assets/'),
    2,
  ],
  ['写 objects 中途', (request) => sqlStarts(request, 'INSERT OR IGNORE INTO objects'), 2],
  ['某张表写到一半(entry_locales)', (request) => sqlStarts(request, 'INSERT OR IGNORE INTO entry_locales'), 3],
  [
    '写清单时',
    (request) => request.service === 'r2' && request.method === 'PUT' && (request.key ?? '').endsWith('manifest.json'),
    1,
  ],
  ['置就绪前(资源已核对)', (request) => sqlStarts(request, 'UPDATE releases SET assets_verified'), 1],
];

/** 只在第 nth 次命中时注入一次故障。 */
function once(match: (request: FakeRequest) => boolean, nth: number, fault: Fault): () => number {
  let seen = 0;
  let injected = 0;
  fake.fault = (request) => {
    if (!match(request)) return undefined;
    seen += 1;
    if (seen !== nth) return undefined;
    injected += 1;
    return fault;
  };
  return () => injected;
}

/** 以每批 1 行发布(走与命令行相同的入口函数),返回退出码与原因码。 */
async function publishSmallBatches(scenario: string): Promise<{ code: number; reason?: string; step?: string }> {
  try {
    await publishBundle(
      {
        bundleDir: sample.dir,
        database: DATABASE,
        bucket: 'test-bucket',
        activate: true,
        batch: { maxRows: 1, maxBytes: 1_000_000 },
      },
      {
        runtime: fake.runtime(),
        credentials: { accountId: 'test-account', token: 'test-token-0123456789' },
        log: () => undefined,
      },
    );
    console.log(`[场景] ${scenario} | publish(每批 1 行)| 退出码: 0`);
    return { code: 0 };
  } catch (error) {
    if (!(error instanceof PublishFailure)) throw error;
    console.log(`[场景] ${scenario} | publish(每批 1 行)| 退出码: 1 | 原因码: ${error.reason} | 步骤: ${error.step}`);
    return { code: 1, reason: error.reason, step: error.step };
  }
}

describe.each(POSITIONS)('中断位置:%s', (name, match, nth) => {
  it('确定失败:退出 1,指针未指向该版本;原样重跑退出 0,结果与一次成功的发布相同', async () => {
    await fake.reset();
    const injected = once(match, nth, { kind: 'status', status: 400 });

    const failed = await publishSmallBatches(`${name}:确定失败`);
    expect(injected()).toBe(1);
    expect(failed.code).toBe(1);
    expect(failed.reason).toBe('rejected');
    expect(failed.step).toBeDefined();
    expect(await pointerOf(fake)).toBeNull();
    expect(await releaseStatus(fake, sample.manifest.releaseId)).not.toBe('ready');

    fake.fault = undefined;
    const rerun = await publishSmallBatches(`${name}:确定失败后重跑`);
    expect(rerun.code).toBe(0);
    expect(await snapshot(fake)).toEqual(reference);
  });

  it('服务端已提交、响应丢失:命令靠重放自行完成,退出 0,结果与一次成功的发布相同', async () => {
    await fake.reset();
    const injected = once(match, nth, { kind: 'lost' });

    const result = await publishSmallBatches(`${name}:响应丢失`);
    expect(injected()).toBe(1);
    expect(result.code).toBe(0);
    expect(fake.sleeps.length).toBeGreaterThan(0);
    expect(await snapshot(fake)).toEqual(reference);
  });
});

describe('经命令行入口的中断与重跑(默认分批)', () => {
  it('写某张表时被拒:退出 1 并说明停在哪一步;原样重跑退出 0', async () => {
    await fake.reset();
    const injected = once((request) => sqlStarts(request, 'INSERT OR IGNORE INTO links'), 1, {
      kind: 'status',
      status: 400,
    });
    const failed = await run('publish(写 links 被拒)', fake, publishArgs(sample.dir));
    expect(injected()).toBe(1);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('原因码 rejected');
    expect(failed.stderr).toContain('表 links');
    expect(await pointerOf(fake)).toBeNull();
    expect(await releaseStatus(fake, sample.manifest.releaseId)).toBe('writing');

    fake.fault = undefined;
    const rerun = await run('publish(写 links 被拒后重跑)', fake, publishArgs(sample.dir));
    expect(rerun.code).toBe(0);
    expect(await snapshot(fake)).toEqual(reference);
  });

  it('就绪请求响应丢失:重放后回读为 ready,退出 0', async () => {
    await fake.reset();
    const injected = once((request) => sqlStarts(request, "UPDATE releases SET status = 'ready'"), 1, {
      kind: 'lost',
    });
    const result = await run('publish(就绪请求响应丢失)', fake, publishArgs(sample.dir));
    expect(injected()).toBe(1);
    expect(result.code).toBe(0);
    expect(await snapshot(fake)).toEqual(reference);
  });
});
