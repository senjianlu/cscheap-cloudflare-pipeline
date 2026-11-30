// TC-11:版本包——文件齐全、行与清单符合契约、releaseId 随输入变化、核对函数拒绝被篡改的包。
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUNDLE_MANIFEST_FILE,
  BUNDLE_ROW_SCHEMAS,
  BUNDLE_TABLES,
  BundleManifest,
  CONTRACT_VERSION,
  EntryLocaleRow,
  EntryRow,
  EntryTagRow,
  LinkRow,
  NavRow,
  RELEASE_SCOPED_TABLES,
  RedirectRow,
  ReleaseAssetRow,
  SiteSnapshot,
  TaxonomyTermRow,
  bundleRowsPath,
  canonicalJson,
  computeReleaseId,
  parseBundleRows,
  serializeBundleRows,
  sha256Hex,
  verifyBundle,
  withReleaseId,
} from '../contract/index.ts';
import { readRows } from './bundle-helpers.ts';
import {
  OTHER_COMMIT,
  type RepoEditor,
  VALID_REPO,
  build,
  cleanup,
  directoryReader,
  listFiles,
  readManifest,
  readText,
  tempDir,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

type Json = Record<string, unknown>;

const CONTRACT_ROW_SCHEMAS = {
  entries: EntryRow,
  entry_locales: EntryLocaleRow,
  entry_tags: EntryTagRow,
  links: LinkRow,
  redirects: RedirectRow,
  release_assets: ReleaseAssetRow,
  taxonomy_terms: TaxonomyTermRow,
  nav: NavRow,
} as const;

let out: string;
let manifest: BundleManifest;

beforeAll(async () => {
  const built = await build('合法仓 → build production', VALID_REPO);
  expect(built.code).toBe(0);
  out = built.out;
  manifest = readManifest(out);
});

describe('版本包的内容', () => {
  it('文件齐全:清单、八张表的行文件、正文对象、资源', () => {
    const files = listFiles(out);
    expect(files).toContain(BUNDLE_MANIFEST_FILE);
    expect(BUNDLE_TABLES).toEqual(RELEASE_SCOPED_TABLES);
    expect(BUNDLE_TABLES).toHaveLength(8);
    for (const table of BUNDLE_TABLES) expect(files).toContain(`rows/${table}.ndjson`);
    expect(files.filter((path) => path.startsWith('rows/'))).toHaveLength(8);
    expect(files.filter((path) => path.startsWith('objects/')).length).toBeGreaterThan(0);
    expect(files.filter((path) => path.startsWith('assets/')).length).toBeGreaterThan(0);
    // 不含由发布方负责的内容。
    expect(files.some((path) => /releases|channel_pointers|objects\.ndjson/.test(path))).toBe(false);
  });

  it('清单符合契约,带来源、频道、提交号、契约版本与 site 快照', () => {
    expect(BundleManifest.safeParse(manifest).success).toBe(true);
    expect(manifest).toMatchObject({
      source: 'example',
      channel: 'production',
      commit: 'a'.repeat(40),
      contractVersion: CONTRACT_VERSION,
    });
    expect(SiteSnapshot.safeParse(manifest.site).success).toBe(true);
    expect(manifest.site.locales).toEqual(['en', 'fr']);
    // 不含时间戳等由发布过程决定的字段。
    expect(Object.keys(manifest).sort()).toEqual(
      ['channel', 'commit', 'contractVersion', 'expected', 'files', 'releaseId', 'site', 'source'].sort(),
    );
  });

  it('每行通过包内行 schema 且不含 release_id;补入 releaseId 后通过契约既有的行 schema', () => {
    let total = 0;
    for (const table of BUNDLE_TABLES) {
      const lines = readText(out, bundleRowsPath(table))
        .split('\n')
        .filter((line) => line !== '');
      for (const line of lines) {
        const row = JSON.parse(line) as Json;
        expect(Object.hasOwn(row, 'release_id')).toBe(false);
        expect(BUNDLE_ROW_SCHEMAS[table].safeParse(row).success, `${table}: ${line}`).toBe(true);
        // 未补 release_id 时不符合契约既有的行 schema;补入后符合。
        expect(CONTRACT_ROW_SCHEMAS[table].safeParse(row).success).toBe(false);
        const full = CONTRACT_ROW_SCHEMAS[table].safeParse(withReleaseId(manifest.releaseId, row));
        expect(full.success, `${table}: ${line}`).toBe(true);
        total += 1;
      }
      // 行按主键排序,一行一条规范 JSON:重新序列化得到相同的文本。
      const parsed = parseBundleRows(table, readText(out, bundleRowsPath(table)));
      expect(serializeBundleRows(table, parsed as never)).toBe(readText(out, bundleRowsPath(table)));
    }
    expect(total).toBeGreaterThan(30);
  });

  it('expected 等于实际计数;assets/ 文件数等于 release_assets 行数', () => {
    const rows = readRows(out);
    const files = listFiles(out);
    const objects = files.filter((path) => path.startsWith('objects/')).length;
    expect(manifest.expected).toEqual({
      entries: rows.entries.length,
      entry_locales: rows.entry_locales.length,
      entry_tags: rows.entry_tags.length,
      links: rows.links.length,
      redirects: rows.redirects.length,
      release_assets: rows.release_assets.length,
      taxonomy_terms: rows.taxonomy_terms.length,
      nav: rows.nav.length,
      objects,
    });
    expect(manifest.expected).toEqual({
      entries: 5,
      entry_locales: 7,
      entry_tags: 4,
      links: 13,
      redirects: 2,
      release_assets: 8,
      taxonomy_terms: 5,
      nav: 2,
      objects: 6,
    });
    expect(files.filter((path) => path.startsWith('assets/'))).toHaveLength(rows.release_assets.length);
    // 没有独立于既有计数结构的字段。
    expect(Object.keys(manifest.expected).sort()).toEqual([...BUNDLE_TABLES, 'objects'].sort());
  });

  it('release.json 的 files 与磁盘一致(路径、摘要、大小)', async () => {
    const onDisk = listFiles(out).filter((path) => path !== BUNDLE_MANIFEST_FILE);
    expect(manifest.files.map((file) => file.path)).toEqual(onDisk);
    for (const file of manifest.files) {
      const bytes = new Uint8Array(readFileSync(join(out, ...file.path.split('/'))));
      expect(file.size).toBe(bytes.byteLength);
      expect(file.sha256).toBe(await sha256Hex(bytes));
    }
  });

  it('releaseId = 去掉 releaseId 字段的清单的规范序列化的 sha256;核对函数通过', async () => {
    const { releaseId, ...rest } = manifest;
    expect(await computeReleaseId(rest)).toBe(releaseId);
    expect(await verifyBundle(directoryReader(out))).toEqual({ ok: true, manifest });
  });
});

describe('releaseId 随输入变化', () => {
  const rebuild = async (
    name: string,
    edit?: (repo: RepoEditor) => void,
    options: { channel?: string; commit?: string } = {},
  ) => {
    const built = await build(name, edit === undefined ? VALID_REPO : variant(edit).dir, options);
    expect(built.code).toBe(0);
    return readManifest(built.out).releaseId;
  };

  it('同一输入重复构建得到相同的 releaseId', async () => {
    expect(await rebuild('合法仓 → 再次 build')).toBe(manifest.releaseId);
    expect(await rebuild('合法仓的原样副本 → build', () => undefined)).toBe(manifest.releaseId);
  });

  it('只改一个标题、只改导航、换频道、换提交号、换来源标识:各得到与原版不同的 releaseId', async () => {
    const ids = {
      title: await rebuild('只改一个标题 → build', (repo) =>
        repo.replace('content/guides/getting-started/en.mdx', 'title: "Getting started"', 'title: "Getting going"'),
      ),
      navigation: await rebuild('只改导航 → build', (repo) =>
        repo.editJson('navigation.json', (nav) => {
          (((nav['groups'] as Json[])[1] as Json)['title'] as Json)['en'] = 'Articles';
        }),
      ),
      channel: await rebuild('换频道 → build preview', (repo) => repo.remove('content/blog/upcoming'), {
        channel: 'preview',
      }),
      commit: await rebuild('换提交号 → build', undefined, { commit: OTHER_COMMIT }),
      source: await rebuild('换来源标识 → build', (repo) =>
        repo.editJson('site.json', (site) => void (site['source'] = 'another-source')),
      ),
    };
    for (const [change, id] of Object.entries(ids)) {
      expect(id, change).toMatch(/^[0-9a-f]{64}$/);
      expect(id, change).not.toBe(manifest.releaseId);
    }
    expect(new Set(Object.values(ids)).size).toBe(5);
  });

  it('换频道的场景里两个频道的内容集合相同:不同的只有频道名', async () => {
    const repo = variant((edit) => edit.remove('content/blog/upcoming'));
    const production = await build('去掉仅预览可见的单元 → build production', repo.dir, { channel: 'production' });
    const preview = await build('去掉仅预览可见的单元 → build preview', repo.dir, { channel: 'preview' });
    const [a, b] = [readManifest(production.out), readManifest(preview.out)];
    expect(a.files).toEqual(b.files);
    expect(a.expected).toEqual(b.expected);
    expect(a.channel).not.toBe(b.channel);
    expect(a.releaseId).not.toBe(b.releaseId);
  });
});

describe('空版本', () => {
  it('没有任何单元进入频道时同样可以构建,核对函数通过', async () => {
    const repo = variant((edit) =>
      edit.editJson('site.json', (site) => void ((site['channels'] as Json)['archive'] = ['retired'])),
    );
    const built = await build('空版本 → build archive', repo.dir, { channel: 'archive' });
    expect(built.code).toBe(0);
    const empty = readManifest(built.out);
    expect(empty.expected).toMatchObject({ entries: 0, entry_locales: 0, entry_tags: 0, links: 0, objects: 0 });
    expect(listFiles(built.out).filter((path) => path.startsWith('objects/'))).toEqual([]);
    for (const table of ['entries', 'entry_locales', 'entry_tags', 'links'] as const) {
      expect(readText(built.out, bundleRowsPath(table))).toBe('');
    }
    expect(listFiles(built.out).filter((path) => path.startsWith('rows/'))).toHaveLength(8);
    expect((await verifyBundle(directoryReader(built.out))).ok).toBe(true);
    expect(empty.releaseId).not.toBe(manifest.releaseId);
  });
});

describe('核对函数拒绝被篡改的包', () => {
  /** 复制一份包并改动,返回核对结果。 */
  async function tampered(edit: (dir: string) => void): Promise<Awaited<ReturnType<typeof verifyBundle>>> {
    const copy = join(tempDir('tamper-'), 'bundle');
    cpSync(out, copy, { recursive: true });
    edit(copy);
    return verifyBundle(directoryReader(copy));
  }

  it('篡改包内任一文件(逐个文件追加一个字节)后都被拒', async () => {
    const files = listFiles(out);
    expect(files.length).toBeGreaterThan(20);
    for (const path of files) {
      const result = await tampered((dir) => {
        const target = join(dir, ...path.split('/'));
        writeFileSync(target, Buffer.concat([readFileSync(target), Buffer.from('\n')]));
      });
      expect(result.ok, path).toBe(false);
    }
  });

  it('逐个文件删除后都被拒', async () => {
    for (const path of listFiles(out)) {
      const result = await tampered((dir) => rmSync(join(dir, ...path.split('/'))));
      expect(result.ok, path).toBe(false);
    }
  });

  it('多出一个清单未列出的文件被拒', async () => {
    const result = await tampered((dir) => writeFileSync(join(dir, 'rows', 'extra.ndjson'), ''));
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? [] : result.problems.join('\n')).toContain('rows/extra.ndjson');
  });

  it.each([
    ['改 releaseId', (value: Json) => void (value['releaseId'] = 'f'.repeat(64))],
    ['改频道', (value: Json) => void (value['channel'] = 'preview')],
    ['改提交号', (value: Json) => void (value['commit'] = 'c'.repeat(40))],
    ['改 expected', (value: Json) => void ((value['expected'] as Json)['entries'] = 99)],
    ['多一个未知字段', (value: Json) => void (value['createdAt'] = '2026-01-01T00:00:00Z')],
  ])('改清单的内容被拒:%s', async (name, edit) => {
    const result = await tampered((dir) => {
      const file = join(dir, BUNDLE_MANIFEST_FILE);
      const value = JSON.parse(readFileSync(file, 'utf8')) as Json;
      edit(value);
      writeFileSync(file, JSON.stringify(value));
    });
    expect(result.ok).toBe(false);
  });

  it('改一行并同步改清单里该文件的摘要与大小,仍因 releaseId 不符被拒', async () => {
    const result = await tampered((dir) => {
      const path = bundleRowsPath('redirects');
      const file = join(dir, ...path.split('/'));
      const text = readFileSync(file, 'utf8').replace('/en/blog/hello-world', '/en/blog/elsewhere');
      writeFileSync(file, text);
      const manifestFile = join(dir, BUNDLE_MANIFEST_FILE);
      const value = JSON.parse(readFileSync(manifestFile, 'utf8')) as BundleManifest;
      const entry = value.files.find((candidate) => candidate.path === path);
      if (entry === undefined) throw new Error('清单里没有该文件');
      entry.size = Buffer.byteLength(text);
      entry.sha256 = createHash('sha256').update(text).digest('hex');
      // 键按规范顺序写回,排除「不是规范序列化」这一条,只留下 releaseId 的不符。
      writeFileSync(manifestFile, canonicalJson(value));
    });
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.problems).toEqual(['releaseId 与清单内容不符']);
  });
});
