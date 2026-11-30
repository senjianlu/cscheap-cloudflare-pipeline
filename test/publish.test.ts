// TC-03:publish 合法样本仓构建出的版本包——写入、就绪、首次激活,并按指针读回。出站请求走替身。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUNDLE_TABLES, PageObject, bundleAssetPath, bundleObjectPath, manifestKey } from '../contract/index.ts';
import { type BundleRows, readRows } from './bundle-helpers.ts';
import {
  BUCKET,
  type FakeCloudflare,
  type RunResult,
  openFake,
  pointerOf,
  publishArgs,
  run,
} from './cloudflare-fake.ts';
import { type BuiltSample, buildA } from './publish-fixture.ts';
import { cleanup } from './repo-fixture.ts';

let fake: FakeCloudflare;
let sample: BuiltSample;
let rows: BundleRows;
let result: RunResult;

beforeAll(async () => {
  fake = await openFake();
  sample = await buildA();
  rows = readRows(sample.dir);
  result = await run('publish 版本包 A(空库首次)', fake, publishArgs(sample.dir));
});

afterAll(async () => {
  await fake.dispose();
  cleanup();
});

describe('publish:合法样本仓的版本包', () => {
  it('样本覆盖资源、空正文条目与导航', () => {
    expect(rows.release_assets.length).toBeGreaterThan(0);
    expect(rows.entry_locales.some((row) => row.object_sha256 === null)).toBe(true);
    expect(rows.nav.length).toBeGreaterThan(0);
  });

  it('退出 0;日志只有步骤、计数与耗时,不含令牌', () => {
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`发布完成:版本 ${sample.manifest.releaseId}`);
    expect(result.stdout).not.toContain('test-token');
    expect(result.stdout).not.toContain('test-account');
  });

  it('各表行数等于 expected;版本行为 ready', async () => {
    const { releaseId, expected } = sample.manifest;
    for (const table of BUNDLE_TABLES) {
      const counted = await fake.db.first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${table} WHERE release_id = ?1`,
        releaseId,
      );
      expect(counted?.n, table).toBe(expected[table]);
    }
    const objects = await fake.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM objects');
    expect(objects?.n).toBe(expected.objects);
    const release = await fake.db.first<Record<string, unknown>>(
      'SELECT source, channel, commit_sha, status, assets_verified, expected, site, created_at FROM releases WHERE release_id = ?1',
      releaseId,
    );
    expect(release).toMatchObject({
      source: sample.manifest.source,
      channel: sample.manifest.channel,
      commit_sha: sample.manifest.commit,
      status: 'ready',
      assets_verified: 1,
      created_at: '2026-03-01T00:00:00.000000000Z',
    });
    expect(JSON.parse(String(release?.['expected']))).toEqual(expected);
    expect(JSON.parse(String(release?.['site']))).toEqual(sample.manifest.site);
  });

  it('指针指向该版本,previous_release 为空', async () => {
    expect(await pointerOf(fake)).toEqual({
      current_release: sample.manifest.releaseId,
      previous_release: null,
      activated_at: '2026-03-01T00:00:00.000000000Z',
    });
  });

  it('按指针读回一页的元数据、正文对象与一个资源,与版本包一致', async () => {
    const pointer = await pointerOf(fake);
    const read = await fake.db.first<Record<string, string | number | null>>(
      `SELECT e.slug, e.category, e.published_at, e.updated_at, e.noindex, e.meta, e.data,
              l.title, l.description, l.summary, l.image_alt, l.object_sha256, o.size, o.body
       FROM entries AS e
       JOIN entry_locales AS l USING (release_id, type, id)
       JOIN objects AS o ON o.sha256 = l.object_sha256
       WHERE e.release_id = ?1 AND e.type = ?2 AND e.slug = ?3 AND l.locale = ?4`,
      pointer?.current_release ?? '',
      'blog.post',
      'hello-world',
      'en',
    );
    if (read === null) throw new Error('按指针没有读到该页');
    const entry = rows.entries.find((row) => row.type === 'blog.post' && row.id === 'hello-world');
    const locale = rows.entry_locales.find(
      (row) => row.type === 'blog.post' && row.id === 'hello-world' && row.locale === 'en',
    );
    if (entry === undefined || locale === undefined || locale.object_sha256 === null) throw new Error('包里缺少该页');
    const objectText = readFileSync(join(sample.dir, ...bundleObjectPath(locale.object_sha256).split('/')), 'utf8');

    expect(read['slug']).toBe(entry.slug);
    expect(read['category']).toBe(entry.category);
    expect(read['published_at']).toBe(entry.published_at);
    expect(read['updated_at']).toBe(entry.updated_at);
    expect(read['noindex']).toBe(entry.noindex);
    expect(JSON.parse(String(read['meta']))).toEqual(entry.meta);
    expect(JSON.parse(String(read['data']))).toEqual(entry.data);
    expect(read['title']).toBe(locale.title);
    expect(read['description']).toBe(locale.description);
    expect(read['summary']).toBe(locale.summary);
    expect(read['image_alt']).toBe(locale.image_alt);
    expect(read['body']).toBe(objectText);
    expect(read['size']).toBe(Buffer.byteLength(objectText));
    expect(PageObject.parse(JSON.parse(String(read['body'])))).toMatchObject({ type: 'blog.post', locale: 'en' });

    // 同一个指针下的一个资源:从库里取它的摘要与文件名,按契约的路径到桶里读回,与版本包的字节一致。
    const asset = await fake.db.first<{ sha256: string; name: string; size: number }>(
      'SELECT sha256, name, size FROM release_assets WHERE release_id = ?1 ORDER BY name LIMIT 1',
      pointer?.current_release ?? '',
    );
    if (asset === null) throw new Error('按指针没有读到资源');
    const key = bundleAssetPath(asset.sha256, asset.name);
    const stored = fake.buckets.get(BUCKET)?.get(key);
    expect(stored?.bytes.byteLength).toBe(asset.size);
    expect(Buffer.from(stored?.bytes ?? []).equals(readFileSync(join(sample.dir, ...key.split('/'))))).toBe(true);
  });

  it('库里每张表的每一行都与版本包逐列一致(含空正文的译文行与导航)', async () => {
    const { releaseId } = sample.manifest;
    const jsonColumns = new Set(['meta', 'data', 'l10n', 'tree']);
    for (const table of BUNDLE_TABLES) {
      const stored = await fake.db.all<Record<string, unknown>>(
        `SELECT * FROM ${table} WHERE release_id = ?1`,
        releaseId,
      );
      const normalized = stored.map((row) =>
        Object.fromEntries(
          Object.entries(row)
            .filter(([column]) => column !== 'release_id')
            .map(([column, value]) => [
              column,
              jsonColumns.has(column) && typeof value === 'string' ? (JSON.parse(value) as unknown) : value,
            ]),
        ),
      );
      expect(normalized, table).toHaveLength(rows[table].length);
      expect(normalized, table).toEqual(expect.arrayContaining(rows[table] as unknown[]));
    }
  });

  it('R2:每个资源的字节与类型和版本包一致,并且有清单', () => {
    const bucket = fake.buckets.get(BUCKET);
    expect(bucket?.size).toBe(rows.release_assets.length + 1);
    for (const asset of rows.release_assets) {
      const key = bundleAssetPath(asset.sha256, asset.name);
      const stored = bucket?.get(key);
      expect(stored?.contentType, key).toBe(asset.mime);
      expect(Buffer.from(stored?.bytes ?? []).equals(readFileSync(join(sample.dir, ...key.split('/')))), key).toBe(
        true,
      );
    }
    const manifest = bucket?.get(manifestKey(sample.manifest.source, sample.manifest.releaseId));
    expect(manifest?.contentType).toBe('application/json');
    expect(Buffer.from(manifest?.bytes ?? []).equals(readFileSync(join(sample.dir, 'release.json')))).toBe(true);
  });

  it('请求形状:R2 只用 GET 与 PUT;各表的批量写入都带 writing 条件,objects 与版本行不带', () => {
    expect(fake.requests.filter((request) => request.service === 'r2').map((request) => request.method)).toEqual(
      expect.arrayContaining(['GET', 'PUT']),
    );
    expect(fake.requests.some((request) => request.service === 'r2' && !['GET', 'PUT'].includes(request.method))).toBe(
      false,
    );
    const inserts = fake.requests.filter((request) => /^INSERT OR IGNORE INTO/.test(request.sql ?? ''));
    for (const request of inserts) {
      const table = /^INSERT OR IGNORE INTO (\w+)/.exec(request.sql ?? '')?.[1] ?? '';
      const guarded = (request.sql ?? '').includes("status = 'writing'");
      expect(guarded, table).toBe((BUNDLE_TABLES as readonly string[]).includes(table));
    }
    expect(inserts.map((request) => /INTO (\w+)/.exec(request.sql ?? '')?.[1])).toEqual([
      'objects',
      'releases',
      ...BUNDLE_TABLES,
    ]);
  });
});
