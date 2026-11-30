// TC-12:只用 contract/bundle.ts 定义的内容读取版本包,按契约写序灌入本地 D1,执行就绪检查与首次激活。
// 文件系统访问只有 directoryReader 一处(实现契约的 BundleReader);行的解析、核对、补 release_id 都来自契约。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACTIVATE_FIRST_SQL,
  BUNDLE_TABLES,
  type BundleManifest,
  type BundleReader,
  type BundleRow,
  type BundleTable,
  ChannelPointerRow,
  INSERT_OBJECT_SQL,
  MARK_ASSETS_VERIFIED_SQL,
  MARK_READY_SQL,
  ObjectRow,
  PageObject,
  READ_POINTER_SQL,
  ReleaseRow,
  bundleObjectPath,
  bundleRowsPath,
  judgeActivation,
  normalizeUtc,
  parseBundleRows,
  rowParams,
  verifyBundle,
  withReleaseId,
} from '../contract/index.ts';
import { type TestDb, openTestDb } from './d1.ts';
import { VALID_REPO, build, cleanup, directoryReader } from './repo-fixture.ts';

let db: TestDb;
let reader: BundleReader;
let manifest: BundleManifest;
const rows = {} as { [T in BundleTable]: BundleRow<T>[] };
const decoder = new TextDecoder();

// 发布方负责的字段,由测试按契约规则生成:时间用规范化的定宽写法。
const CREATED_AT = normalizeUtc('2026-03-01T00:00:00Z') ?? '';
const ACTIVATED_AT = normalizeUtc('2026-03-01T00:05:00.25Z') ?? '';

async function readText(path: string): Promise<string> {
  return decoder.decode(await reader.read(path));
}

beforeAll(async () => {
  const built = await build('合法仓 → build production', VALID_REPO);
  expect(built.code).toBe(0);
  reader = directoryReader(built.out);
  db = await openTestDb();
});

afterAll(async () => {
  await db.dispose();
  cleanup();
});

describe('版本包 → 本地 D1', () => {
  it('读包:先核对每个文件的摘要与 releaseId', async () => {
    const verified = await verifyBundle(reader);
    if (!verified.ok) throw new Error(verified.problems.join('\n'));
    manifest = verified.manifest;
    for (const table of BUNDLE_TABLES) {
      (rows[table] as BundleRow[]) = parseBundleRows(table, await readText(bundleRowsPath(table)));
    }
    expect(rows.entries.length).toBe(manifest.expected.entries);
  });

  it('按契约写序写入:objects → releases(writing)→ 各表行', async () => {
    // objects 表的行由发布方根据 objects/ 下的文件写入:摘要 = 文件名,size = 字节数。
    const objectPaths = manifest.files.filter((file) => file.path.startsWith('objects/'));
    expect(objectPaths).toHaveLength(manifest.expected.objects);
    for (const file of objectPaths) {
      const sha256 = file.path.slice('objects/'.length, -'.json'.length);
      expect(file.path).toBe(bundleObjectPath(sha256));
      const row = ObjectRow.parse({ sha256, kind: 'page', size: file.size, body: await readText(file.path) });
      expect(await db.run(INSERT_OBJECT_SQL, ...rowParams('objects', row))).toBe(1);
    }

    // releases 行:来源、频道、提交号、契约版本、expected、site 取自清单;其余三列由发布方生成。
    const release = ReleaseRow.parse({
      release_id: manifest.releaseId,
      source: manifest.source,
      channel: manifest.channel,
      commit_sha: manifest.commit,
      contract_version: manifest.contractVersion,
      status: 'writing',
      expected: manifest.expected,
      assets_verified: 0,
      site: manifest.site,
      created_at: CREATED_AT,
    });
    expect(await db.insert('releases', release)).toBe(1);

    for (const table of BUNDLE_TABLES) {
      for (const row of rows[table]) {
        expect(await db.insert(table, withReleaseId(manifest.releaseId, row))).toBe(1);
      }
    }
    for (const table of BUNDLE_TABLES) {
      const counted = await db.first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${table} WHERE release_id = ?1`,
        manifest.releaseId,
      );
      expect(counted?.n, table).toBe(manifest.expected[table]);
    }
  });

  it('就绪检查:资源核对前不就绪;核对后通过并变为 ready', async () => {
    expect(await db.run(MARK_READY_SQL, manifest.releaseId)).toBe(0);
    expect(await db.run(MARK_ASSETS_VERIFIED_SQL, manifest.releaseId)).toBe(1);
    expect(await db.run(MARK_READY_SQL, manifest.releaseId)).toBe(1);
    const release = await db.first<{ status: string; assets_verified: number }>(
      'SELECT status, assets_verified FROM releases WHERE release_id = ?1',
      manifest.releaseId,
    );
    expect(release).toEqual({ status: 'ready', assets_verified: 1 });
  });

  it('首次激活成功', async () => {
    const changes = await db.run(
      ACTIVATE_FIRST_SQL,
      manifest.releaseId,
      manifest.source,
      manifest.channel,
      ACTIVATED_AT,
    );
    const pointer = await db.first<Record<string, unknown>>(READ_POINTER_SQL, manifest.source, manifest.channel);
    expect(judgeActivation({ changes, target: manifest.releaseId, pointer: ChannelPointerRow.parse(pointer) })).toBe(
      'activated',
    );
    expect(pointer).toEqual({
      source: manifest.source,
      channel: manifest.channel,
      current_release: manifest.releaseId,
      previous_release: null,
      activated_at: ACTIVATED_AT,
    });
  });

  it('按指针读回一页的元数据与正文对象,与版本包一致', async () => {
    const pointer = await db.first<{ current_release: string }>(READ_POINTER_SQL, manifest.source, manifest.channel);
    const releaseId = pointer?.current_release ?? '';
    const read = await db.first<Record<string, string | number | null>>(
      `SELECT e.slug, e.category, e.published_at, e.updated_at, e.noindex, e.meta, e.data,
              l.title, l.description, l.summary, l.image_alt, l.object_sha256, o.size, o.body
       FROM entries AS e
       JOIN entry_locales AS l USING (release_id, type, id)
       JOIN objects AS o ON o.sha256 = l.object_sha256
       WHERE e.release_id = ?1 AND e.type = ?2 AND e.slug = ?3 AND l.locale = ?4`,
      releaseId,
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
    const objectText = await readText(bundleObjectPath(locale.object_sha256));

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
    expect(read['object_sha256']).toBe(locale.object_sha256);
    expect(read['body']).toBe(objectText);
    expect(read['size']).toBe(Buffer.byteLength(objectText));
    expect(PageObject.parse(JSON.parse(String(read['body'])))).toMatchObject({
      type: 'blog.post',
      id: 'hello-world',
      locale: 'en',
    });
  });

  it('版本的配置快照可从 releases.site 读回', async () => {
    const release = await db.first<{ site: string; expected: string }>(
      'SELECT site, expected FROM releases WHERE release_id = ?1',
      manifest.releaseId,
    );
    expect(JSON.parse(release?.site ?? '')).toEqual(manifest.site);
    expect(JSON.parse(release?.expected ?? '')).toEqual(manifest.expected);
  });
});
