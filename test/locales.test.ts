// TC-09:译文与空正文——有效译文、过期译文、只有主稿、正文为空的 wiki.site。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BundleManifest, PageObject } from '../contract/index.ts';
import { type BundleRows, elements, localeRow, objectExists, readPage, readRows } from './bundle-helpers.ts';
import { VALID_REPO, build, cleanup, listFiles, readManifest, readText, validate } from './repo-fixture.ts';

afterAll(cleanup);

let out: string;
let rows: BundleRows;
let manifest: BundleManifest;

beforeAll(async () => {
  const built = await build('合法仓 → build production', VALID_REPO);
  expect(built.code).toBe(0);
  out = built.out;
  rows = readRows(out);
  manifest = readManifest(out);
});

const localesOf = (type: string, id: string): string[] =>
  rows.entry_locales.filter((row) => row.type === type && row.id === id).map((row) => row.locale);

const edgesFrom = (id: string, locale: string): string[] =>
  rows.links
    .filter((row) => row.source_id === id && row.source_locale === locale)
    .map((row) => `${row.target_type}:${row.target_key}`);

/** 包里全部页对象的 (类型, id, 语言)。 */
function pagesInBundle(): string[] {
  return listFiles(out)
    .filter((path) => path.startsWith('objects/'))
    .map((path) => PageObject.parse(JSON.parse(readText(out, path))))
    .map((page) => `${page.type}:${page.id}:${page.locale}`)
    .sort();
}

describe('有效译文(blog.post:hello-world 的 fr)', () => {
  it('正常产生译文行、对象与引用边', () => {
    const row = localeRow(rows, 'blog.post', 'hello-world', 'fr');
    expect(row).toMatchObject({ title: 'Bonjour le monde', description: "Un article d'exemple." });
    expect(row?.object_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(objectExists(out, row?.object_sha256 ?? '')).toBe(true);
    expect(pagesInBundle()).toContain('blog.post:hello-world:fr');
    expect(edgesFrom('hello-world', 'fr').sort()).toEqual(['docs.page:quick-start', 'wiki.event:spring-update']);
  });
});

describe('过期译文(wiki.event:spring-update 的 fr)', () => {
  it('validate 只给出警告', async () => {
    const result = await validate('合法仓 → validate', VALID_REPO);
    expect(result.code).toBe(0);
    expect(result.warnings).toEqual([
      expect.objectContaining({ file: 'content/events/spring-update/fr.mdx', at: 'frontmatter.sourceDigest' }),
    ]);
  });

  it('该语言没有译文行、对象与引用边', () => {
    expect(localesOf('wiki.event', 'spring-update')).toEqual(['en']);
    expect(pagesInBundle()).not.toContain('wiki.event:spring-update:fr');
    // 过期译文的正文里引用了 wiki.site:example-market 与 wiki.guide:getting-started,都不计入。
    expect(edgesFrom('spring-update', 'fr')).toEqual([]);
    expect(edgesFrom('spring-update', 'en')).toEqual(['wiki.site:example-market']);
  });

  it('指向它的引用退到默认语言;目标有有效译文时用该语言', () => {
    const page = readPage(out, rows, 'blog.post', 'hello-world', 'fr');
    if (page === undefined) throw new Error('缺少法文页对象');
    expect(elements(page.body, 'a').map((link) => link.properties.href)).toEqual([
      '/en/events/spring-update',
      '/fr/docs/quick-start',
    ]);
  });
});

describe('只有主稿(wiki.guide:getting-started)', () => {
  it('只有默认语言的译文行与对象;别的语言引用它时退到默认语言', () => {
    expect(localesOf('wiki.guide', 'getting-started')).toEqual(['en']);
    expect(pagesInBundle().filter((page) => page.startsWith('wiki.guide:getting-started:'))).toEqual([
      'wiki.guide:getting-started:en',
    ]);
  });
});

describe('正文为空的 wiki.site(example-market)', () => {
  it('有译文行,object_sha256 为空,不产生对象文件', () => {
    const row = localeRow(rows, 'wiki.site', 'example-market', 'en');
    expect(row).toMatchObject({
      title: 'Example Market',
      description: 'A marketplace used as sample data.',
      l10n: { tagline: 'Trade with confidence.' },
      object_sha256: null,
    });
    expect(pagesInBundle().some((page) => page.startsWith('wiki.site:example-market:'))).toBe(false);
  });

  it('expected 的对象数不含它:等于被引用的不同对象数,也等于对象文件数', () => {
    const referenced = new Set(rows.entry_locales.map((row) => row.object_sha256).filter((sha) => sha !== null));
    expect(manifest.expected.objects).toBe(referenced.size);
    expect(pagesInBundle()).toHaveLength(referenced.size);
    expect(manifest.expected.entry_locales).toBe(rows.entry_locales.length);
    expect(rows.entry_locales.length).toBe(referenced.size + 1);
  });
});
