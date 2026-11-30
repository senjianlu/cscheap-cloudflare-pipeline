// TC-05:幂等——同一个版本包连续发布三次;发布 A 后发布 B 再重复发布 B。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type FakeCloudflare, openFake, pointerOf, publishArgs, run, snapshot } from './cloudflare-fake.ts';
import { type BuiltSample, buildA, buildB } from './publish-fixture.ts';
import { cleanup } from './repo-fixture.ts';

let fake: FakeCloudflare;
let a: BuiltSample;
let b: BuiltSample;

// 每次运行用不同的时钟:指针的 activated_at 若被重写,就会与第一次不同。
const at = (minute: number) => ({ now: () => new Date(Date.UTC(2026, 2, 1, 0, minute, 0)) });
const stamp = (minute: number): string => `2026-03-01T00:${String(minute).padStart(2, '0')}:00.000000000Z`;

beforeAll(async () => {
  fake = await openFake();
  a = await buildA();
  b = await buildB();
  expect(b.manifest.releaseId).not.toBe(a.manifest.releaseId);
});

afterAll(async () => {
  await fake.dispose();
  cleanup();
});

describe('幂等', () => {
  it('同一个版本包连续发布三次:都退出 0,第二、三次不改指针的三列,库与桶不变', async () => {
    expect((await run('第 1 次发布 A', fake, publishArgs(a.dir), at(1))).code).toBe(0);
    const pointer = await pointerOf(fake);
    expect(pointer).toEqual({ current_release: a.manifest.releaseId, previous_release: null, activated_at: stamp(1) });
    const after = await snapshot(fake);

    for (const [index, minute] of [
      [2, 2],
      [3, 3],
    ] as const) {
      const before = fake.requests.length;
      const again = await run(`第 ${index} 次发布 A`, fake, publishArgs(a.dir), at(minute));
      expect(again.code).toBe(0);
      expect(again.stdout).toContain('已是当前版本');
      expect(await pointerOf(fake)).toEqual(pointer);
      expect(await snapshot(fake)).toEqual(after);
      // 重复发布不上传任何对象。
      expect(fake.requests.slice(before).filter((request) => request.method === 'PUT')).toEqual([]);
    }
  });

  it('发布 A 后发布 B 再重复发布 B:previous_release 仍是 A', async () => {
    expect((await run('发布 B', fake, publishArgs(b.dir), at(10))).code).toBe(0);
    const pointer = await pointerOf(fake);
    expect(pointer).toEqual({
      current_release: b.manifest.releaseId,
      previous_release: a.manifest.releaseId,
      activated_at: stamp(10),
    });
    const after = await snapshot(fake);

    const again = await run('重复发布 B', fake, publishArgs(b.dir), at(11));
    expect(again.code).toBe(0);
    expect(await pointerOf(fake)).toEqual(pointer);
    expect(await snapshot(fake)).toEqual(after);
  });

  it('两个版本共用的正文对象只存一份;A 的行在发布 B 之后原样保留', async () => {
    const shared = await fake.db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM (
         SELECT object_sha256 FROM entry_locales WHERE object_sha256 IS NOT NULL
         GROUP BY object_sha256 HAVING COUNT(DISTINCT release_id) = 2
       )`,
    );
    expect(shared?.n).toBeGreaterThan(0);
    const entries = await fake.db.first<{ n: number }>(
      'SELECT COUNT(*) AS n FROM entries WHERE release_id = ?1',
      a.manifest.releaseId,
    );
    expect(entries?.n).toBe(a.manifest.expected.entries);
  });
});
