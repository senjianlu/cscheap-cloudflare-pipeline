// TC-07:分批——5000 个条目的合成版本包;行数据使单批超过 1 MB 的版本包。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BUNDLE_MANIFEST_FILE,
  BUNDLE_TABLES,
  type BundleManifest,
  type BundleRow,
  bundleObjectPath,
  bundleRowsPath,
  computeReleaseId,
  serializeBundleManifest,
  serializeBundleRows,
  sha256Hex,
  utf8Bytes,
  verifyBundle,
} from '../contract/index.ts';
import { BATCH_LIMITS, directoryReader, splitBatches } from '../publish/publish.ts';
import { type FakeCloudflare, openFake, pointerOf, publishArgs, releaseStatus, run } from './cloudflare-fake.ts';
import { buildA } from './publish-fixture.ts';
import { cleanup, tempDir } from './repo-fixture.ts';

let fake: FakeCloudflare;
let base: BundleManifest;

beforeAll(async () => {
  fake = await openFake();
  base = (await buildA()).manifest;
});
beforeEach(() => fake.reset());
afterAll(async () => {
  await fake.dispose();
  cleanup();
});

interface Synthetic {
  entries: BundleRow<'entries'>[];
  entry_locales: BundleRow<'entry_locales'>[];
  /** 正文对象的文本(文件名取其摘要)。 */
  objects: string[];
}

/** 按契约写出一个合成版本包(其余六张表为空);来源、频道、site 快照沿用样本仓的清单。 */
async function writeSynthetic(content: Synthetic): Promise<{ dir: string; manifest: BundleManifest }> {
  const dir = join(tempDir('synthetic-'), 'bundle');
  const files = new Map<string, Uint8Array>();
  for (const table of BUNDLE_TABLES) {
    const rows = table === 'entries' ? content.entries : table === 'entry_locales' ? content.entry_locales : [];
    files.set(bundleRowsPath(table), utf8Bytes(serializeBundleRows(table, rows as never[])));
  }
  for (const text of content.objects) {
    const bytes = utf8Bytes(text);
    files.set(bundleObjectPath(await sha256Hex(bytes)), bytes);
  }
  const listed = [];
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path) ?? new Uint8Array();
    listed.push({ path, sha256: await sha256Hex(bytes), size: bytes.byteLength });
  }
  const rest = {
    source: base.source,
    channel: base.channel,
    commit: base.commit,
    contractVersion: base.contractVersion,
    site: base.site,
    expected: {
      entries: content.entries.length,
      entry_locales: content.entry_locales.length,
      entry_tags: 0,
      links: 0,
      redirects: 0,
      release_assets: 0,
      taxonomy_terms: 0,
      nav: 0,
      objects: content.objects.length,
    },
    files: listed,
  };
  const manifest: BundleManifest = { releaseId: await computeReleaseId(rest), ...rest };
  for (const [path, bytes] of files) {
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  writeFileSync(join(dir, BUNDLE_MANIFEST_FILE), serializeBundleManifest(manifest));
  const verified = await verifyBundle(directoryReader(dir));
  if (!verified.ok) throw new Error(`合成版本包不合法:${verified.problems.join(';')}`);
  return { dir, manifest };
}

const entry = (index: number, data: Record<string, unknown> = {}): BundleRow<'entries'> => ({
  type: 'blog.post',
  id: `post-${String(index).padStart(5, '0')}`,
  slug: `post-${String(index).padStart(5, '0')}`,
  category: null,
  published_at: null,
  updated_at: null,
  noindex: 0,
  meta: {},
  data,
});

const locale = (index: number, objectSha256: string | null = null): BundleRow<'entry_locales'> => ({
  type: 'blog.post',
  id: `post-${String(index).padStart(5, '0')}`,
  locale: 'en',
  title: `Post ${index}`,
  description: 'Synthetic entry.',
  seo_title: null,
  summary: null,
  image_alt: null,
  l10n: null,
  object_sha256: objectSha256,
});

/** 每个请求都在上限之内;返回各表的批数。 */
function checkRequests(): Record<string, number> {
  const batches: Record<string, number> = {};
  for (const request of fake.requests) {
    if (request.service !== 'd1') continue;
    const params = request.params ?? [];
    expect(params.length).toBeLessThanOrEqual(100);
    if (!(request.sql ?? '').includes('json_each')) continue;
    const table = /INTO (\w+)/.exec(request.sql ?? '')?.[1] ?? '';
    const payload = String(params[0]);
    expect(Buffer.byteLength(payload), table).toBeLessThanOrEqual(1_000_000);
    expect((JSON.parse(payload) as unknown[]).length, table).toBeLessThanOrEqual(2000);
    batches[table] = (batches[table] ?? 0) + 1;
  }
  return batches;
}

async function count(table: string, releaseId: string): Promise<number> {
  const row = await fake.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE release_id = ?1`, releaseId);
  return row?.n ?? -1;
}

describe('分批', () => {
  it('上限取值:每批不超过 2000 行、JSON 参数不超过 1 MB', () => {
    expect(BATCH_LIMITS).toEqual({ maxRows: 2000, maxBytes: 1_000_000 });
  });

  it('5000 个条目:按行数切成 3 批,每个请求都在上限内,发布成功且行数相符', async () => {
    const indexes = Array.from({ length: 5000 }, (_, index) => index);
    const bundle = await writeSynthetic({
      entries: indexes.map((index) => entry(index)),
      entry_locales: indexes.map((index) => locale(index)),
      objects: [],
    });
    const result = await run('发布 5000 个条目的合成版本包', fake, publishArgs(bundle.dir));
    expect(result.code).toBe(0);
    const batches = checkRequests();
    expect(batches['entries']).toBe(3);
    expect(batches['entry_locales']).toBe(3);
    expect(await count('entries', bundle.manifest.releaseId)).toBe(5000);
    expect(await count('entry_locales', bundle.manifest.releaseId)).toBe(5000);
    expect(await releaseStatus(fake, bundle.manifest.releaseId)).toBe('ready');
    expect((await pointerOf(fake))?.current_release).toBe(bundle.manifest.releaseId);
  });

  it('行数据超过 1 MB(行数不到 2000):按字节切批,发布成功且行数相符', async () => {
    // 300 行、每行约 5 KB ≈ 1.5 MB;6 个正文对象、每个约 200 KB ≈ 1.2 MB。
    const objects = Array.from({ length: 6 }, (_, index) => JSON.stringify({ index, text: 'x'.repeat(200_000) }));
    const digests = await Promise.all(objects.map((text) => sha256Hex(utf8Bytes(text))));
    const indexes = Array.from({ length: 300 }, (_, index) => index);
    const bundle = await writeSynthetic({
      entries: indexes.map((index) => entry(index, { note: `${index}-${'y'.repeat(5000)}` })),
      entry_locales: indexes.map((index) => locale(index, digests[index] ?? null)),
      objects,
    });
    const result = await run('发布行数据超过 1 MB 的合成版本包', fake, publishArgs(bundle.dir));
    expect(result.code).toBe(0);
    const batches = checkRequests();
    expect(batches['entries']).toBe(2);
    expect(batches['objects']).toBe(2);
    expect(batches['entry_locales']).toBe(1);
    expect(await count('entries', bundle.manifest.releaseId)).toBe(300);
    const stored = await fake.db.first<{ n: number; bytes: number }>(
      'SELECT COUNT(*) AS n, SUM(size) AS bytes FROM objects',
    );
    expect(stored?.n).toBe(6);
    expect(stored?.bytes).toBe(objects.reduce((sum, text) => sum + Buffer.byteLength(text), 0));
    expect(await releaseStatus(fake, bundle.manifest.releaseId)).toBe('ready');
  });

  it('splitBatches:含多字节字符时按 UTF-8 字节计;单行就超限时独占一批;空输入没有批', () => {
    expect(splitBatches([], { maxRows: 10, maxBytes: 100 })).toEqual([]);
    const rows = [['汉'.repeat(20)], ['汉'.repeat(20)], ['a']];
    const batches = splitBatches(rows, { maxRows: 10, maxBytes: 100 });
    expect(batches.map((batch) => (JSON.parse(batch) as unknown[]).length)).toEqual([1, 2]);
    for (const batch of batches) expect(Buffer.byteLength(batch)).toBeLessThanOrEqual(100);
    const oversized = splitBatches([['a'], ['b'.repeat(500)], ['c']], { maxRows: 10, maxBytes: 100 });
    expect(oversized.map((batch) => (JSON.parse(batch) as unknown[]).length)).toEqual([1, 1, 1]);
    expect(splitBatches([['a'], ['b'], ['c']], { maxRows: 2, maxBytes: 100 })).toHaveLength(2);
  });
});
