// TC-09:环境与失败处理——缺环境变量、401、连续 5xx 超过重试次数、一次 429 后成功。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RETRY_DELAYS_MS } from '../publish/client.ts';
import {
  ACCOUNT,
  DATABASE,
  type FakeCloudflare,
  type FakeRequest,
  TOKEN,
  openFake,
  pointerOf,
  publishArgs,
  releaseStatus,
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

const objectsInsert = (request: FakeRequest): boolean =>
  (request.sql ?? '').startsWith('INSERT OR IGNORE INTO objects');

describe('环境变量', () => {
  it.each([
    ['缺令牌', { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, 'CLOUDFLARE_API_TOKEN'],
    ['缺账户', { CLOUDFLARE_API_TOKEN: TOKEN }, 'CLOUDFLARE_ACCOUNT_ID'],
    ['令牌为空串', { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: '' }, 'CLOUDFLARE_API_TOKEN'],
  ])('publish %s:退出 2,不发请求,只报变量名', async (name, env, missing) => {
    const result = await run(`publish ${name}`, fake, publishArgs(sample.dir), { env });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`缺少环境变量:${missing}`);
    expect(result.stdout + result.stderr).not.toContain(TOKEN);
    expect(fake.requests).toEqual([]);
  });

  it('migrate 与 rollback 缺环境变量同样退出 2', async () => {
    expect((await run('migrate 缺环境变量', fake, ['migrate', '--database', DATABASE], { env: {} })).code).toBe(2);
    expect(
      (
        await run(
          'rollback 缺环境变量',
          fake,
          ['rollback', '--database', DATABASE, '--source', 'example', '--channel', 'production'],
          { env: {} },
        )
      ).code,
    ).toBe(2);
    expect(fake.requests).toEqual([]);
  });

  it('账户与令牌不接受命令行参数', async () => {
    const result = await run('publish --token', fake, [...publishArgs(sample.dir), '--token', 'x']);
    expect(result.code).toBe(2);
    expect(fake.requests).toEqual([]);
  });
});

describe('接口失败', () => {
  it('401:退出 1,不重试,日志与错误信息里不出现令牌', async () => {
    const wrong = 'wrong-token-abcdef';
    const result = await run('publish(令牌无效,接口返回 401)', fake, publishArgs(sample.dir), {
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: wrong },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 rejected');
    expect(result.stderr).toContain('HTTP 401');
    expect(result.stdout + result.stderr).not.toContain(wrong);
    expect(result.stdout + result.stderr).not.toContain(ACCOUNT);
    expect(fake.requests).toHaveLength(1);
    expect(fake.sleeps).toEqual([]);
  });

  it('连续 5xx 超过重试次数:退出 1,说明停在哪一步;只报告这一步没做完,不推断版本状态', async () => {
    fake.fault = (request) => (objectsInsert(request) ? { kind: 'status', status: 503 } : undefined);
    const result = await run('publish(写 objects 连续 503)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 incomplete');
    expect(result.stderr).toContain('停在步骤「正文对象」');
    expect(result.stderr).toContain('HTTP 503');
    expect(result.stderr).not.toMatch(/尚未就绪|未就绪|指针/);
    expect(fake.requests.filter(objectsInsert)).toHaveLength(RETRY_DELAYS_MS.length + 1);
    expect(fake.sleeps).toEqual([...RETRY_DELAYS_MS]);
    expect(await pointerOf(fake)).toBeNull();

    // 故障消失后原样重跑即可完成。
    fake.fault = undefined;
    expect((await run('publish(503 之后重跑)', fake, publishArgs(sample.dir))).code).toBe(0);
    expect(await releaseStatus(fake, sample.manifest.releaseId)).toBe('ready');
  });

  it('一次 429 后成功:重试一次,退出 0', async () => {
    let limited = 0;
    fake.fault = (request) => {
      if (!objectsInsert(request) || limited > 0) return undefined;
      limited += 1;
      return { kind: 'status', status: 429 };
    };
    const result = await run('publish(一次 429)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(0);
    expect(limited).toBe(1);
    expect(fake.requests.filter(objectsInsert)).toHaveLength(2);
    expect(fake.sleeps).toEqual([RETRY_DELAYS_MS[0]]);
    expect((await pointerOf(fake))?.current_release).toBe(sample.manifest.releaseId);
  });

  it('网络错误一次后成功(R2 上传):重试后退出 0', async () => {
    let failed = 0;
    fake.fault = (request) => {
      if (request.service !== 'r2' || request.method !== 'PUT' || failed > 0) return undefined;
      failed += 1;
      return { kind: 'network' };
    };
    const result = await run('publish(R2 上传一次网络错误)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(0);
    expect(failed).toBe(1);
  });

  it('上传后读回的大小不符:退出 1、原因码 verify-failed', async () => {
    // 替身把第一个资源存成空对象(模拟上传被截断)。
    const original = fake.fetch;
    let truncated = false;
    const fetch = ((input: Parameters<typeof original>[0], init?: RequestInit) => {
      if (!truncated && init?.method === 'PUT') {
        truncated = true;
        return original(input, { ...init, body: new Uint8Array() });
      }
      return original(input, init);
    }) as typeof original;
    const result = await run('publish(上传被截断)', fake, publishArgs(sample.dir), { fetch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 verify-failed');
    expect(await pointerOf(fake)).toBeNull();
  });

  it('就绪条件不满足(库里少了一行且版本仍在写):退出 1、原因码 not-ready,并报出差异', async () => {
    // 让 entry_tags 的写入「成功但没写进去」:替身对该请求返回成功而不执行。
    const original = fake.fetch;
    const fetch = ((input: Parameters<typeof original>[0], init?: RequestInit) => {
      if (typeof init?.body === 'string' && init.body.includes('INSERT OR IGNORE INTO entry_tags')) {
        return Promise.resolve(
          new Response(JSON.stringify({ success: true, errors: [], result: [{ results: [], meta: { changes: 0 } }] }), {
            status: 200,
          }),
        );
      }
      return original(input, init);
    }) as typeof original;
    const result = await run('publish(一张表没写进去)', fake, publishArgs(sample.dir), { fetch });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 not-ready');
    expect(result.stderr).toMatch(new RegExp(`entry_tags 实际 0 / 应有 ${sample.manifest.expected.entry_tags}`));
    expect(await releaseStatus(fake, sample.manifest.releaseId)).toBe('writing');
    expect(await pointerOf(fake)).toBeNull();
  });
});

// 评审 R-02 / T-02:收到响应头之后响应体中途断开,同样是「结果未知」,要进入有限次重放。
describe('响应体读取中断', () => {
  const starts = (request: FakeRequest, prefix: string): boolean => (request.sql ?? '').startsWith(prefix);
  const READY = "UPDATE releases SET status = 'ready'";
  const SWITCH = 'INSERT INTO channel_pointers';

  async function reference(): Promise<Record<string, unknown>> {
    expect((await run('基准:一次成功的发布', fake, publishArgs(sample.dir))).code).toBe(0);
    const value = await snapshot(fake);
    await fake.reset();
    return value;
  }

  /** 只在第一次命中时把响应体截断。 */
  function cutOnce(match: (request: FakeRequest) => boolean): () => number {
    let cut = 0;
    fake.fault = (request) => {
      if (!match(request) || cut > 0) return undefined;
      cut += 1;
      return { kind: 'cut' };
    };
    return () => cut;
  }

  it('D1 写入已提交、响应体中途断开:重放后发布完成,最终内容与一次成功的发布相同', async () => {
    const expected = await reference();
    const entries = (request: FakeRequest): boolean => starts(request, 'INSERT OR IGNORE INTO entries');
    const cut = cutOnce(entries);
    const result = await run('publish(写 entries 的响应体中断一次)', fake, publishArgs(sample.dir));
    expect(cut()).toBe(1);
    expect(result.code).toBe(0);
    expect(fake.requests.filter(entries)).toHaveLength(2);
    expect(fake.sleeps).toEqual([RETRY_DELAYS_MS[0]]);
    expect(await snapshot(fake)).toEqual(expected);
  });

  it('R2 GET 的响应体中途断开:重试后成功,最终内容与一次成功的发布相同', async () => {
    const expected = await reference();
    // 先让桶里有对象(GET 才有正文可断):发布一次;再发布时每个资源的 GET 都返回正文。
    expect((await run('先发布一次', fake, publishArgs(sample.dir))).code).toBe(0);
    const before = fake.requests.length;
    const cut = cutOnce((request) => request.service === 'r2' && request.method === 'GET');
    const result = await run('publish(R2 GET 的响应体中断一次)', fake, publishArgs(sample.dir));
    expect(cut()).toBe(1);
    expect(result.code).toBe(0);
    expect(fake.sleeps).toEqual([RETRY_DELAYS_MS[0]]);
    // 对象没有因为读失败而被重新上传。
    expect(fake.requests.slice(before).filter((request) => request.method === 'PUT')).toEqual([]);
    expect(await snapshot(fake)).toEqual(expected);
  });

  it('写入步骤的响应体连续中断超过重试次数:退出 1、原因码 incomplete,指出步骤;重跑完成', async () => {
    const expected = await reference();
    fake.fault = (request) => (objectsInsert(request) ? { kind: 'cut' } : undefined);
    const result = await run('publish(写 objects 的响应体一直中断)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 incomplete');
    expect(result.stderr).toContain('停在步骤「正文对象」');
    expect(result.stderr).toContain('响应体读取中断');
    expect(fake.requests.filter(objectsInsert)).toHaveLength(RETRY_DELAYS_MS.length + 1);
    expect(fake.sleeps).toEqual([...RETRY_DELAYS_MS]);
    expect(await pointerOf(fake)).toBeNull();

    fake.fault = undefined;
    expect((await run('publish(中断消失后重跑)', fake, publishArgs(sample.dir))).code).toBe(0);
    expect(await snapshot(fake)).toEqual(expected);
  });

  it('就绪请求的响应体连续中断:重试用尽后回读版本行,核定为 ready,退出 0', async () => {
    const expected = await reference();
    fake.fault = (request) => (starts(request, READY) ? { kind: 'cut' } : undefined);
    const result = await run('publish(就绪请求的响应体一直中断)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(0);
    expect(fake.requests.filter((request) => starts(request, READY))).toHaveLength(RETRY_DELAYS_MS.length + 1);
    expect(await snapshot(fake)).toEqual(expected);
  });

  it('激活请求的响应体连续中断:重试用尽后回读指针,核定为已指向本版本,退出 0', async () => {
    const expected = await reference();
    fake.fault = (request) => (starts(request, SWITCH) ? { kind: 'cut' } : undefined);
    const result = await run('publish(激活请求的响应体一直中断)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(0);
    expect(fake.requests.filter((request) => starts(request, SWITCH))).toHaveLength(RETRY_DELAYS_MS.length + 1);
    expect((await pointerOf(fake))?.current_release).toBe(sample.manifest.releaseId);
    expect(await snapshot(fake)).toEqual(expected);
  });

  it('激活请求与其后的回读响应体都中断:退出 1、原因码 outcome-unknown;重跑报告实际结果', async () => {
    await reference();
    let down = false;
    fake.fault = (request) => {
      if (starts(request, SWITCH)) down = true;
      return down ? { kind: 'cut' } : undefined;
    };
    const result = await run('publish(激活与回读的响应体都中断)', fake, publishArgs(sample.dir));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 outcome-unknown');
    expect((await pointerOf(fake))?.current_release).toBe(sample.manifest.releaseId);

    fake.fault = undefined;
    const rerun = await run('publish(重跑)', fake, publishArgs(sample.dir));
    expect(rerun.code).toBe(0);
    expect(rerun.stdout).toContain('已是当前版本');
  });
});
