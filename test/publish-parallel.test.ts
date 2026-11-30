// 资源并行上传(0.2.0):资源步骤以有限并发(上限 6)处理,每个资源内部仍是「查 → 传 → 核对」。
// 40 个资源的版本包经替身发布:同时在途的资源请求数不超过 6 且大于 1;某个资源上传失败时,原因码与串行时相同
// (确定被拒 = rejected,上传后核对不符 = verify-failed,结果未知 = incomplete),指针未动;重跑后退出 0,
// 桶内资源齐全,库与桶的内容与串行发布的结果相同。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bundleAssetPath } from '../contract/index.ts';
import { ASSET_CONCURRENCY } from '../publish/publish.ts';
import { readRows } from './bundle-helpers.ts';
import {
  BUCKET,
  type FakeCloudflare,
  type FakeRequest,
  openFake,
  pointerOf,
  publishArgs,
  run,
  snapshot,
} from './cloudflare-fake.ts';
import { VALID_REPO, build, cleanup, png, readManifest, variant } from './repo-fixture.ts';

const TOTAL_ASSETS = 40;
const POST = 'content/blog/hello-world';

let fake: FakeCloudflare;
let dir: string;
let assetKeys: string[];
let serial: Record<string, unknown>;

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

const isAssetRequest = (request: Pick<FakeRequest, 'service' | 'key'>): boolean =>
  request.service === 'r2' && (request.key ?? '').startsWith('assets/');

/** 资源请求在替身里多停一拍,使并发的请求确实重叠;同时记下同一时刻在途的资源请求数的最大值。 */
function trackInFlight(): { readonly fetch: typeof fetch; max: () => number } {
  let inFlight = 0;
  let max = 0;
  const tracked: typeof fetch = async (input, init) => {
    const key = decodeURIComponent(new URL(urlOf(input)).pathname).split('/objects/')[1] ?? '';
    const asset = key.startsWith('assets/');
    if (asset) max = Math.max(max, ++inFlight);
    try {
      if (asset) await new Promise((tick) => setImmediate(tick));
      return await fake.fetch(input, init);
    } finally {
      if (asset) inFlight -= 1;
    }
  };
  return { fetch: tracked, max: () => max };
}

/** 把出站请求排成一队、一个一个发:得到串行发布的结果作为基准。 */
function serialized(): typeof fetch {
  let tail: Promise<unknown> = Promise.resolve();
  return (input, init) => {
    const next = tail.then(() => fake.fetch(input, init));
    tail = next.catch(() => undefined);
    return next;
  };
}

beforeAll(async () => {
  fake = await openFake();
  // 合法仓已有若干资源;在 hello-world 的正文末尾补足到 40 个(各不相同的小图)。
  const base = readManifest((await build('合法仓 → build production', VALID_REPO)).out).expected.release_assets;
  const extra = TOTAL_ASSETS - base;
  const repo = variant((edit) => {
    const lines: string[] = [];
    for (let index = 0; index < extra; index += 1) {
      edit.write(`${POST}/pics/p${index}.png`, png(index + 1, 1));
      lines.push(`![Picture ${index}](./pics/p${index}.png)`);
    }
    const body = edit.read(`${POST}/en.mdx`);
    edit.write(`${POST}/en.mdx`, `${body}\n${lines.join('\n\n')}\n`);
  });
  const built = await build('40 个资源的样本仓 → build production', repo.dir);
  expect(built.errors).toEqual([]);
  dir = built.out;
  const rows = readRows(dir);
  expect(rows.release_assets).toHaveLength(TOTAL_ASSETS);
  assetKeys = rows.release_assets.map((asset) => bundleAssetPath(asset.sha256, asset.name));

  // 基准:所有请求串行时的发布结果。
  expect((await run('基准:串行发布(请求逐个发出)', fake, publishArgs(dir), { fetch: serialized() })).code).toBe(0);
  serial = await snapshot(fake);
});
beforeEach(() => fake.reset());
afterAll(async () => {
  await fake.dispose();
  cleanup();
});

/** 桶里有全部 40 个资源。 */
function bucketHasAllAssets(): boolean {
  const bucket = fake.buckets.get(BUCKET);
  return assetKeys.every((key) => bucket?.has(key) === true);
}

/** 注入故障的资源:取清单中间的一个。 */
const targetKey = (): string => assetKeys[17] ?? '';

describe('并发', () => {
  it(`同时在途的资源请求数不超过 ${ASSET_CONCURRENCY} 且大于 1;结果与串行发布相同`, async () => {
    expect(ASSET_CONCURRENCY).toBe(6);
    const tracked = trackInFlight();
    const result = await run('并行发布 40 个资源', fake, publishArgs(dir), { fetch: tracked.fetch });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`[资源] 共 ${TOTAL_ASSETS} 个,上传 ${TOTAL_ASSETS} 个`);
    expect(tracked.max()).toBeGreaterThan(1);
    expect(tracked.max()).toBeLessThanOrEqual(ASSET_CONCURRENCY);
    expect(bucketHasAllAssets()).toBe(true);
    expect(await snapshot(fake)).toEqual(serial);
  });
});

describe('某个资源上传失败', () => {
  it('确定被拒(HTTP 403):退出 1,原因码 rejected(与串行时相同),指针未动;重跑退出 0,结果与串行发布相同', async () => {
    fake.fault = (request) =>
      isAssetRequest(request) && request.method === 'PUT' && request.key === targetKey()
        ? { kind: 'status', status: 403 }
        : undefined;
    const tracked = trackInFlight();
    const failed = await run('并行发布(一个资源的上传被拒)', fake, publishArgs(dir), { fetch: tracked.fetch });
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('原因码 rejected');
    expect(failed.stderr).toContain('停在步骤「资源」');
    expect(failed.stderr).toContain('HTTP 403');
    expect(tracked.max()).toBeLessThanOrEqual(ASSET_CONCURRENCY);
    expect(await pointerOf(fake)).toBeNull();
    // 失败之后不再开始新的资源,也不进入后面的步骤。
    expect(
      fake.requests.filter((request) => request.service === 'd1' && (request.sql ?? '').startsWith('INSERT')),
    ).toEqual([]);

    fake.fault = undefined;
    const again = await run('原样重跑', fake, publishArgs(dir), { fetch: trackInFlight().fetch });
    expect(again.code).toBe(0);
    expect(bucketHasAllAssets()).toBe(true);
    expect(await snapshot(fake)).toEqual(serial);
  });

  it('结果未知(持续 503,重试用尽):原因码 incomplete;重跑退出 0', async () => {
    fake.fault = (request) =>
      isAssetRequest(request) && request.method === 'PUT' && request.key === targetKey()
        ? { kind: 'status', status: 503 }
        : undefined;
    const failed = await run('并行发布(一个资源的上传结果未知)', fake, publishArgs(dir));
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('原因码 incomplete');
    expect(failed.stderr).toContain('停在步骤「资源」');
    expect(await pointerOf(fake)).toBeNull();

    fake.fault = undefined;
    expect((await run('原样重跑', fake, publishArgs(dir))).code).toBe(0);
    expect(await snapshot(fake)).toEqual(serial);
  });

  it('上传后读回的大小不符:原因码 verify-failed;重跑退出 0', async () => {
    let tampered = false;
    fake.before = (request) => {
      // 该资源上传之后的那次读回之前,把桶里的对象截短。
      if (tampered || !isAssetRequest(request) || request.method !== 'GET' || request.key !== targetKey()) return;
      const stored = fake.buckets.get(BUCKET)?.get(targetKey());
      if (stored === undefined) return;
      tampered = true;
      fake.buckets.get(BUCKET)?.set(targetKey(), { ...stored, bytes: stored.bytes.slice(1) });
    };
    const failed = await run('并行发布(一个资源上传后读回不符)', fake, publishArgs(dir));
    expect(tampered).toBe(true);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('原因码 verify-failed');
    expect(failed.stderr).toContain('停在步骤「资源」');
    expect(await pointerOf(fake)).toBeNull();

    fake.before = undefined;
    expect((await run('原样重跑', fake, publishArgs(dir))).code).toBe(0);
    expect(await snapshot(fake)).toEqual(serial);
  });
});

describe('其余步骤', () => {
  it('仍然串行:D1 请求从不重叠', async () => {
    let inFlight = 0;
    let max = 0;
    const tracked: typeof fetch = async (input, init) => {
      const d1 = urlOf(input).includes('/d1/');
      if (d1) max = Math.max(max, ++inFlight);
      try {
        if (d1) await new Promise((tick) => setImmediate(tick));
        return await fake.fetch(input, init);
      } finally {
        if (d1) inFlight -= 1;
      }
    };
    expect((await run('并行发布(观察 D1 请求)', fake, publishArgs(dir), { fetch: tracked })).code).toBe(0);
    expect(max).toBe(1);
  });
});
