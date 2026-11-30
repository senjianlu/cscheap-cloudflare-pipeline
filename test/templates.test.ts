// templates/ 下的示例 site.json 与每个脚手架单元都通过契约校验,且与类型注册表不漂移。
import { cpSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { imageSize } from 'image-size';
import { afterAll, describe, expect, it } from 'vitest';
import {
  GIT_TYPE_KEYS,
  type GitTypeKey,
  SYNC_TYPE_KEYS,
  SiteConfig,
  TYPE_REGISTRY,
  checkSize,
  createContract,
  jsonSchemaSources,
} from '../contract/index.ts';
import { RepoEditor, cleanup, tempDir, validate } from './repo-fixture.ts';

afterAll(cleanup);

const templatesDir = fileURLToPath(new URL('../templates/', import.meta.url));
const SITE_FILE = 'site.json';
/** 模板用的站点配置就是模板目录里的示例 site.json。 */
const siteText = readFileSync(`${templatesDir}${SITE_FILE}`, 'utf8');
const SITE = SiteConfig.parse(JSON.parse(siteText));
const contract = createContract(SITE);
const EXAMPLE_LOCALE = SITE.defaultLocale;

/**
 * 拆出 frontmatter 与正文。模板的 frontmatter 只用「键: JSON 字符串」这一种写法,
 * 这里按这个子集解析;遇到别的写法直接报错(完整的 YAML 解析属于「校验」任务)。
 */
function splitMdx(raw: string): { frontmatterText: string; frontmatter: Record<string, unknown>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  if (match === null) throw new Error('模板正文缺少 frontmatter');
  const frontmatterText = match[1] ?? '';
  const frontmatter: Record<string, unknown> = {};
  for (const line of frontmatterText.split('\n')) {
    const pair = /^([A-Za-z][A-Za-z0-9]*): (".*")$/.exec(line);
    if (pair === null) throw new Error(`模板 frontmatter 只支持「键: "字符串"」:${line}`);
    frontmatter[pair[1] ?? ''] = JSON.parse(pair[2] ?? '""') as unknown;
  }
  return { frontmatterText, frontmatter, body: match[2] ?? '' };
}

const files = (type: string): string[] => readdirSync(`${templatesDir}${type}`).sort();
const read = (type: string, name: string): string => readFileSync(`${templatesDir}${type}/${name}`, 'utf8');

describe('模板与注册表一一对应', () => {
  it('每个 source: git 的类型都有模板,除示例 site.json 外没有多余的内容', () => {
    const directories = readdirSync(templatesDir).filter((name) => statSync(`${templatesDir}${name}`).isDirectory());
    expect(directories.sort()).toEqual([...GIT_TYPE_KEYS].sort());
    expect(readdirSync(templatesDir).sort()).toEqual([...directories, SITE_FILE].sort());
  });

  it('同步类型没有模板', () => {
    for (const type of SYNC_TYPE_KEYS) expect(readdirSync(templatesDir)).not.toContain(type);
  });
});

describe('示例 site.json', () => {
  it('通过契约与生成的 JSON Schema 来源,体积在上限内', () => {
    expect(checkSize('site', siteText).ok).toBe(true);
    expect(SiteConfig.safeParse(JSON.parse(siteText)).success).toBe(true);
    expect(jsonSchemaSources()['site']?.safeParse(JSON.parse(siteText)).success).toBe(true);
  });

  it('启用全部 Git 类型,每个 urlPattern 都含语言占位;示例值只用保留域名与示例语言', () => {
    expect(Object.keys(SITE.types).sort()).toEqual([...GIT_TYPE_KEYS].sort());
    for (const settings of Object.values(SITE.types)) expect(settings.urlPattern).toContain('{locale}');
    expect(SITE.locales).toEqual(['en', 'fr']);
    expect(SITE.assetHosts).toEqual(['cdn.example.com']);
  });

  it('用示例 site.json 与全部模板拼成的内容仓通过 validate', async () => {
    const repo = new RepoEditor(tempDir('templates-'));
    cpSync(`${templatesDir}${SITE_FILE}`, repo.path(SITE_FILE));
    for (const type of GIT_TYPE_KEYS)
      cpSync(`${templatesDir}${type}`, repo.path(`content/${type}`), { recursive: true });
    // 模板里的作者、分类、标签是占位键;内容仓需要在词表里登记它们。
    const term = { labels: { [SITE.defaultLocale]: 'Example' } };
    repo.writeJson('taxonomy/authors.json', {
      schemaVersion: 1,
      vocabulary: 'authors',
      terms: { 'example-author': term },
    });
    repo.writeJson('taxonomy/categories.json', {
      schemaVersion: 1,
      vocabulary: 'categories',
      terms: { 'example-category': term },
    });
    repo.writeJson('taxonomy/tags.json', { schemaVersion: 1, vocabulary: 'tags', terms: { 'example-tag': term } });

    const result = await validate('示例 site.json + 全部模板 → validate', repo.dir);
    expect(result.issues).toEqual([]);
    expect(result.code).toBe(0);
  });
});

describe.each(GIT_TYPE_KEYS)('templates/%s', (type: GitTypeKey) => {
  const mode = TYPE_REGISTRY[type].body;

  it('item.json 通过契约(带示例站点上下文与只校验格式两种)', () => {
    const raw = read(type, 'item.json');
    expect(checkSize('item', raw).ok).toBe(true);
    const value: unknown = JSON.parse(raw);
    const parsed = contract.item.safeParse(value);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
    expect(parsed.data?.type).toBe(type);
    expect(jsonSchemaSources()[type]?.safeParse(value).success).toBe(true);
    // 占位值来自示例站点配置:参与者在 actors 内。
    expect(parsed.data?.workflow.every((entry) => (SITE.actors as readonly string[]).includes(entry.by))).toBe(true);
  });

  if (mode === 'generated') {
    it('generated 类型的模板只有 item.json', () => {
      expect(files(type)).toEqual(['item.json']);
      expect(contract.localeFiles(type).safeParse({}).success).toBe(true);
    });
    return;
  }

  if (type === 'blog.post') {
    it('含 item.json、一份示例语言的主稿与占位分享图', () => {
      expect(files(type)).toEqual([`${EXAMPLE_LOCALE}.mdx`, 'item.json', 'og.png']);
      const item = JSON.parse(read(type, 'item.json')) as { seo: { ogImage: string } };
      expect(item.seo.ogImage).toBe('og.png');
      const image = readFileSync(`${templatesDir}${type}/og.png`);
      expect(checkSize('asset', image).ok).toBe(true);
      expect(imageSize(image)).toMatchObject({ type: 'png', width: 1200, height: 630 });
    });
  } else {
    it('只含 item.json 与一份示例语言的主稿', () => {
      expect(files(type)).toEqual([`${EXAMPLE_LOCALE}.mdx`, 'item.json']);
    });
  }

  it('主稿的 frontmatter 与语言文件规则通过契约', () => {
    const { frontmatterText, frontmatter, body } = splitMdx(read(type, `${EXAMPLE_LOCALE}.mdx`));
    expect(checkSize('frontmatter', frontmatterText).ok).toBe(true);
    const direct = contract.frontmatter(type, EXAMPLE_LOCALE).safeParse(frontmatter);
    expect(direct.success ? [] : direct.error.issues).toEqual([]);
    const fileSet = contract.localeFiles(type).safeParse({ [EXAMPLE_LOCALE]: { frontmatter, body } });
    expect(fileSet.success ? [] : fileSet.error.issues).toEqual([]);
    expect(body.trim().length).toBeGreaterThan(0);
  });
});
