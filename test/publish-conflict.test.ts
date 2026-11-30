// TC-06:冲突、并发与不合格目标。
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { batchInsertSql, bundleAssetPath, manifestKey } from '../contract/index.ts';
import { readRows } from './bundle-helpers.ts';
import {
  BUCKET,
  DATABASE,
  type FakeCloudflare,
  type FakeRequest,
  Paced,
  type RunResult,
  openFake,
  pointerOf,
  publishArgs,
  releaseStatus,
  run,
  snapshot,
} from './cloudflare-fake.ts';
import { type BuiltSample, buildA, buildB } from './publish-fixture.ts';
import { build, cleanup, readManifest, tempDir, variant } from './repo-fixture.ts';

let fake: FakeCloudflare;
let a: BuiltSample;
let b: BuiltSample;
let c: BuiltSample;

const starts = (request: FakeRequest, prefix: string): boolean => (request.sql ?? '').startsWith(prefix);
const SWITCH = 'UPDATE channel_pointers';

beforeAll(async () => {
  fake = await openFake();
  a = await buildA();
  b = await buildB();
  const repo = variant((edit) => edit.replace('content/blog/hello-world/en.mdx', 'Intro paragraph', 'Third intro'));
  const built = await build('第三个版本包 C', repo.dir);
  c = { dir: built.out, manifest: readManifest(built.out) };
});

beforeEach(() => fake.reset());

afterAll(async () => {
  await fake.dispose();
  cleanup();
});

/** 在第一次命中时执行一次动作(钩子里再发起的请求不再触发)。 */
function interject(match: (request: FakeRequest) => boolean, action: () => Promise<unknown>): () => boolean {
  let fired = false;
  fake.before = async (request) => {
    if (fired || !match(request)) return;
    fired = true;
    await action();
  };
  return () => fired;
}

describe('冲突:发布 B 开始之后、激活之前,别的发布切换了指针', () => {
  it('别的切换发生在 B 的写入阶段:B 退出 1,指针保持别人写入的值,B 的版本行为 ready', async () => {
    expect((await run('发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    const fired = interject(
      (request) => starts(request, 'INSERT OR IGNORE INTO entries'),
      async () => expect((await run('(B 写入期间)别的进程发布 C', fake, publishArgs(c.dir))).code).toBe(0),
    );

    const result = await run('发布 B(写入阶段被别的发布抢先)', fake, publishArgs(b.dir));
    expect(fired()).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 conflict');
    expect(await pointerOf(fake)).toMatchObject({
      current_release: c.manifest.releaseId,
      previous_release: a.manifest.releaseId,
    });
    expect(await releaseStatus(fake, b.manifest.releaseId)).toBe('ready');
  });

  it('别的切换发生在 B 激活前一刻:B 退出 1,指针保持别人写入的值,B 的版本行为 ready', async () => {
    expect((await run('发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    expect((await run('发布 C(只写到就绪)', fake, publishArgs(c.dir, '--no-activate'))).code).toBe(0);
    // B 的切换语句即将执行时,别的进程先把指针切到 C。
    const fired = interject(
      (request) => starts(request, SWITCH),
      async () =>
        expect(
          (
            await run('(B 激活前一刻)别的进程把指针指向 C', fake, [
              'rollback',
              '--database',
              DATABASE,
              '--source',
              'example',
              '--channel',
              'production',
              '--to',
              c.manifest.releaseId,
            ])
          ).code,
        ).toBe(0),
    );

    const result = await run('发布 B(激活前一刻被抢先)', fake, publishArgs(b.dir));
    expect(fired()).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 conflict');
    expect(await pointerOf(fake)).toMatchObject({
      current_release: c.manifest.releaseId,
      previous_release: a.manifest.releaseId,
    });
    expect(await releaseStatus(fake, b.manifest.releaseId)).toBe('ready');
  });

  it('首次激活时别的发布先建了指针:同样判为冲突', async () => {
    const fired = interject(
      (request) => starts(request, 'INSERT INTO channel_pointers'),
      async () => expect((await run('(B 首次激活前一刻)别的进程发布 C', fake, publishArgs(c.dir))).code).toBe(0),
    );
    const result = await run('发布 B(首次激活被抢先)', fake, publishArgs(b.dir));
    expect(fired()).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 conflict');
    expect(await pointerOf(fake)).toMatchObject({ current_release: c.manifest.releaseId, previous_release: null });
  });
});

describe('两个进程交错发布同一个版本包', () => {
  async function reference(): Promise<Record<string, unknown>> {
    expect((await run('基准:单次发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    const value = await snapshot(fake);
    await fake.reset();
    return value;
  }

  function start(label: string): { paced: Paced; result: Promise<RunResult> } {
    const paced = new Paced(fake.fetch);
    const result = run(label, fake, publishArgs(a.dir), { fetch: paced.fetch }).finally(() => {
      paced.finished = true;
    });
    return { paced, result };
  }

  it('按请求逐个交替执行:双方都退出 0,最终内容与单次发布相同', async () => {
    const expected = await reference();
    const first = start('进程一发布 A(逐请求交替)');
    const second = start('进程二发布 A(逐请求交替)');
    let moving = true;
    while (moving) {
      const one = await first.paced.step();
      const two = await second.paced.step();
      moving = one || two;
    }
    expect((await first.result).code).toBe(0);
    expect((await second.result).code).toBe(0);
    expect(first.paced.released).toBeGreaterThan(10);
    expect(second.paced.released).toBeGreaterThan(10);
    expect(await snapshot(fake)).toEqual(expected);
  });

  it('其中一个在另一个已就绪并激活后才写完:双方都退出 0,已就绪版本的行没有被改动', async () => {
    const expected = await reference();
    const first = start('进程一发布 A(先完成)');
    const second = start('进程二发布 A(中途停下,等对方激活后再继续)');
    // 交替执行,直到双方都写过 entries(进程二此时停在各表行写到一半的位置)。
    const wroteEntries = (): number =>
      fake.requests.filter((request) => starts(request, 'INSERT OR IGNORE INTO entries')).length;
    while (wroteEntries() < 2) {
      await first.paced.step();
      await second.paced.step();
    }
    await first.paced.drain();
    expect((await first.result).code).toBe(0);
    expect(await releaseStatus(fake, a.manifest.releaseId)).toBe('ready');
    expect((await pointerOf(fake))?.current_release).toBe(a.manifest.releaseId);
    const ready = await snapshot(fake);
    expect(ready).toEqual(expected);

    const before = fake.requests.length;
    await second.paced.drain();
    expect((await second.result).code).toBe(0);
    // 进程二在版本就绪之后确实还发了各表的写入请求,但库与桶逐行逐对象未变。
    expect(
      fake.requests.slice(before).filter((request) => starts(request, 'INSERT OR IGNORE INTO')).length,
    ).toBeGreaterThan(0);
    expect(await snapshot(fake)).toEqual(ready);
  });

  it('版本就绪之后,迟到的批量写入影响 0 行(条件在语句里,由数据库判定)', async () => {
    expect((await run('发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    const before = await snapshot(fake);
    const late = JSON.stringify([['late-tag', 'blog.post', 'hello-world']]);
    const [result] = await fake.db.transaction([
      { sql: batchInsertSql('entry_tags'), params: [late, a.manifest.releaseId] },
    ]);
    expect(result?.changes).toBe(0);
    expect(await snapshot(fake)).toEqual(before);

    // 对照:版本仍为 writing 时,同一条语句会写入。
    await fake.db.run("UPDATE releases SET status = 'writing' WHERE release_id = ?1", a.manifest.releaseId);
    const [written] = await fake.db.transaction([
      { sql: batchInsertSql('entry_tags'), params: [late, a.manifest.releaseId] },
    ]);
    expect(written?.changes).toBe(1);
  });
});

describe('其他情形', () => {
  it('同一个已就绪的版本换一个空桶再发布:新桶里资源与清单齐全,库不变', async () => {
    expect((await run('发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    const tablesBefore = (await snapshot(fake))['tables'];
    const result = await run('发布 A 到另一个空桶', fake, [
      'publish',
      a.dir,
      '--database',
      DATABASE,
      '--bucket',
      'second-bucket',
    ]);
    expect(result.code).toBe(0);
    const first = fake.buckets.get(BUCKET);
    const second = fake.buckets.get('second-bucket');
    expect(second?.size).toBe(first?.size);
    for (const asset of readRows(a.dir).release_assets) {
      const key = bundleAssetPath(asset.sha256, asset.name);
      expect(Buffer.from(second?.get(key)?.bytes ?? []).equals(readFileSync(join(a.dir, ...key.split('/')))), key).toBe(
        true,
      );
    }
    expect(second?.has(manifestKey(a.manifest.source, a.manifest.releaseId))).toBe(true);
    expect((await snapshot(fake))['tables']).toEqual(tablesBefore);
  });

  it('激活请求已提交而响应丢失、随后的回读也失败:退出 1、原因码 outcome-unknown;重跑后报告实际结果', async () => {
    expect((await run('发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    let down = false;
    fake.fault = (request) => {
      if (down) return { kind: 'network' };
      if (!starts(request, SWITCH)) return undefined;
      down = true;
      return { kind: 'lost' };
    };

    const result = await run('发布 B(激活响应丢失,回读也失败)', fake, publishArgs(b.dir));
    expect(down).toBe(true);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 outcome-unknown');
    expect(result.stderr).toContain('无法确认');
    // 恢复指引保持原意图:用同一个版本包重跑 publish,目标仍是 B。
    expect(result.stderr).toContain(`用同一个版本包重跑 publish(目标仍是版本 ${b.manifest.releaseId})`);
    // 输出不声称指针未动(实际上它已经切换)。
    expect(result.stderr).not.toMatch(/指针未改动|指针未动|没有切换|尚未指向/);
    expect((await pointerOf(fake))?.current_release).toBe(b.manifest.releaseId);

    fake.fault = undefined;
    const rerun = await run('发布 B(重跑)', fake, publishArgs(b.dir));
    expect(rerun.code).toBe(0);
    expect(rerun.stdout).toContain('已是当前版本');
    expect(await pointerOf(fake)).toMatchObject({
      current_release: b.manifest.releaseId,
      previous_release: a.manifest.releaseId,
    });
  });

  it('激活请求没有到达服务端、回读也失败:同样是 outcome-unknown;重跑后完成切换', async () => {
    expect((await run('发布 A', fake, publishArgs(a.dir))).code).toBe(0);
    let down = false;
    fake.fault = (request) => {
      if (starts(request, SWITCH)) down = true;
      return down ? { kind: 'network' } : undefined;
    };
    const result = await run('发布 B(激活请求与回读都失败)', fake, publishArgs(b.dir));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 outcome-unknown');
    expect((await pointerOf(fake))?.current_release).toBe(a.manifest.releaseId);

    fake.fault = undefined;
    const rerun = await run('发布 B(重跑)', fake, publishArgs(b.dir));
    expect(rerun.code).toBe(0);
    expect(rerun.stdout).toContain('指针已指向本版本');
    expect((await pointerOf(fake))?.current_release).toBe(b.manifest.releaseId);
  });

  it('被改过一个字节的版本包:在发任何请求之前被拒', async () => {
    const dir = join(tempDir('tampered-'), 'bundle');
    cpSync(a.dir, dir, { recursive: true });
    const target = join(dir, 'rows', 'entries.ndjson');
    const bytes = readFileSync(target);
    bytes[10] = (bytes[10] ?? 0) ^ 0x01;
    writeFileSync(target, bytes);

    const result = await run('发布被改过一个字节的版本包', fake, publishArgs(dir));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('原因码 bundle-invalid');
    expect(fake.requests).toEqual([]);
  });

  it('--no-activate:写到就绪但不动指针;之后不带该选项再发布即激活', async () => {
    const result = await run('发布 A --no-activate', fake, publishArgs(a.dir, '--no-activate'));
    expect(result.code).toBe(0);
    expect(await releaseStatus(fake, a.manifest.releaseId)).toBe('ready');
    expect(await pointerOf(fake)).toBeNull();
    expect(
      fake.requests.some((request) => /channel_pointers/.test(request.sql ?? '') && !starts(request, 'SELECT')),
    ).toBe(false);

    expect((await run('再发布 A(激活)', fake, publishArgs(a.dir))).code).toBe(0);
    expect((await pointerOf(fake))?.current_release).toBe(a.manifest.releaseId);
  });
});
