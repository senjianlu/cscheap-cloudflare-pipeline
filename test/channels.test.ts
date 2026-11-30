// TC-06:按频道的检查——频道外的硬引用、导航过滤、页面路径冲突与 urlPattern 的占位要求。各场景用独立的样本变体。
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { type BundleRow, parseBundleRows } from '../contract/index.ts';
import {
  BODY_FIRST_LINE,
  type RepoEditor,
  build,
  cleanup,
  findIssue,
  mdx,
  readText,
  validate,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

type Json = Record<string, unknown>;

const POST_ITEM = 'content/blog/hello-world/item.json';
const NAV = 'navigation.json';

function navRows(out: string): BundleRow<'nav'>[] {
  return parseBundleRows('nav', readText(out, 'rows/nav.ndjson'));
}

function setPattern(repo: RepoEditor, type: string, urlPattern: string): void {
  repo.editJson('site.json', (site) => void ((site['types'] as Json)[type] = { urlPattern }));
}

describe('(甲)已发布的页硬引用仅预览可见的页', () => {
  // blog.post:upcoming 的 stage 是 reviewed:进 preview,不进 production。
  const viaRefs = variant((repo) =>
    repo.editJson(POST_ITEM, (item) => {
      (item['refs'] as Json[]).push({ rel: 'related', target: 'blog.post:upcoming' });
    }),
  );
  const viaBody = variant((repo) =>
    repo.write(
      'content/guides/getting-started/en.mdx',
      mdx('Getting started', 'The first steps.', 'Read the [upcoming post](ref:blog.post:upcoming).\n'),
    ),
  );

  it('信封 refs:build 生产频道退出 1 并指出引用,不写输出', async () => {
    const result = await build('甲 信封 refs → build production', viaRefs.dir, { channel: 'production' });
    expect(result.code).toBe(1);
    const issue = findIssue(result.errors, { file: POST_ITEM, at: 'refs.2.target' });
    expect(issue?.message).toContain('频道 production');
    expect(issue?.message).toContain('blog.post:upcoming');
    expect(existsSync(result.out)).toBe(false);
  });

  it('信封 refs:build 预览频道成功', async () => {
    const result = await build('甲 信封 refs → build preview', viaRefs.dir, { channel: 'preview' });
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
  });

  it('信封 refs:validate 报出生产频道的那条错误(预览频道没有错误)', async () => {
    const result = await validate('甲 信封 refs → validate', viaRefs.dir);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ file: POST_ITEM, at: 'refs.2.target' });
    expect(result.errors[0]?.message).toContain('频道 production');
  });

  it('正文引用:生产频道退出 1 并给出行号,预览频道成功,validate 只报生产频道', async () => {
    const file = 'content/guides/getting-started/en.mdx';
    const production = await build('甲 正文引用 → build production', viaBody.dir, { channel: 'production' });
    expect(production.code).toBe(1);
    expect(
      findIssue(production.errors, { file, at: `行 ${BODY_FIRST_LINE}`, message: /频道 production/ }),
    ).toBeDefined();
    expect(existsSync(production.out)).toBe(false);

    const preview = await build('甲 正文引用 → build preview', viaBody.dir, { channel: 'preview' });
    expect(preview.code).toBe(0);

    const checked = await validate('甲 正文引用 → validate', viaBody.dir);
    expect(checked.code).toBe(1);
    expect(checked.errors).toHaveLength(1);
    expect(checked.errors[0]?.message).toContain('频道 production');
  });
});

describe('(乙)导航的频道过滤', () => {
  // 第 0 组:已发布页、仅预览可见页、同步类型;第 1 组:只含仅预览可见页。
  const repo = variant((edit) =>
    edit.editJson(NAV, (nav) => {
      nav['groups'] = [
        { title: { en: 'Mixed' }, pages: ['blog.post:hello-world', 'blog.post:upcoming', 'item:skins/Example-Item_1'] },
        { title: { en: 'Preview only' }, pages: ['blog.post:upcoming'] },
      ];
    }),
  );

  it('生产频道:保留已发布页与同步类型条目,去掉仅预览可见页并有警告,空分组被移除', async () => {
    const result = await build('乙 → build production', repo.dir, { channel: 'production' });
    expect(result.code).toBe(0);
    expect(result.errors).toEqual([]);
    for (const row of navRows(result.out)) {
      expect(row.tree).toEqual([{ title: 'Mixed', pages: ['blog.post:hello-world', 'item:skins/Example-Item_1'] }]);
    }
    expect(navRows(result.out).map((row) => row.locale)).toEqual(['en', 'fr']);
    const dropped = result.warnings.filter((issue) => issue.file === NAV);
    expect(dropped.map((issue) => issue.at)).toEqual(['groups.0.pages.1', 'groups.1.pages.0']);
    expect(dropped.every((issue) => issue.message.includes('频道 production'))).toBe(true);
  });

  it('预览频道:全部保留,没有导航警告', async () => {
    const result = await build('乙 → build preview', repo.dir, { channel: 'preview' });
    expect(result.code).toBe(0);
    for (const row of navRows(result.out)) {
      expect(row.tree).toEqual([
        { title: 'Mixed', pages: ['blog.post:hello-world', 'blog.post:upcoming', 'item:skins/Example-Item_1'] },
        { title: 'Preview only', pages: ['blog.post:upcoming'] },
      ]);
    }
    expect(result.warnings.filter((issue) => issue.file === NAV)).toEqual([]);
  });

  it('validate:只有警告(生产频道的两条),退出 0', async () => {
    const result = await validate('乙 → validate', repo.dir);
    expect(result.code).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.warnings.filter((issue) => issue.file === NAV)).toHaveLength(2);
  });

  it('原本就没有条目的分组不算「因此变空」,保留', async () => {
    const empty = variant((edit) =>
      edit.editJson(NAV, (nav) => void (nav['groups'] = [{ title: { en: 'Empty' }, pages: [] }])),
    );
    const result = await build('乙 原本为空的分组 → build production', empty.dir);
    expect(result.code).toBe(0);
    expect(navRows(result.out)[0]?.tree).toEqual([{ title: 'Empty', pages: [] }]);
  });
});

describe('(丙)不同类型、不同语言算出同一路径', () => {
  // blog.post:语言在前、slug 在后;wiki.guide:slug 在前、语言在后。
  // 文章 slug = fr 的英文页是 /en/fr;指南 slug = en 的法文页也是 /en/fr。
  const repo = variant((edit) => {
    setPattern(edit, 'blog.post', '/{locale}/{slug}');
    setPattern(edit, 'wiki.guide', '/{slug}/{locale}');
    edit.editJson('content/blog/hello-world/item.json', (item) => void (item['slug'] = 'fr'));
    edit.remove('content/blog/hello-world/fr.mdx');
    edit.editJson('content/guides/getting-started/item.json', (item) => void (item['slug'] = 'en'));
    const main = edit.read('content/guides/getting-started/en.mdx');
    const digest = createHash('sha256').update(main).digest('hex');
    edit.write(
      'content/guides/getting-started/fr.mdx',
      mdx('Premiers pas', 'Les premiers pas.', '## Premiers pas\n\nTexte.\n', `sourceDigest: "${digest}"\n`),
    );
  });

  it('构建退出 1 并指出两个冲突的页,不写输出', async () => {
    const result = await build('丙 → build production', repo.dir);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(1);
    const [issue] = result.errors;
    expect(issue?.message).toContain('/en/fr');
    const pages = [issue?.file, issue?.message].join(' ');
    expect(pages).toContain('content/blog/hello-world/en.mdx');
    expect(pages).toContain('content/guides/getting-started/fr.mdx');
    expect(existsSync(result.out)).toBe(false);
  });

  it('validate 对每个频道各报一次', async () => {
    const result = await validate('丙 → validate', repo.dir);
    expect(result.code).toBe(1);
    expect(result.errors.map((issue) => issue.message.slice(0, 14)).sort()).toEqual([
      expect.stringContaining('频道 preview') as string,
      expect.stringContaining('频道 production') as string,
    ]);
  });
});

describe('urlPattern 的占位要求', () => {
  it.each([
    ['(丁)缺语言占位', '/blog/{slug}', /\{locale\}/],
    ['(戊)既无 slug 也无 id 占位', '/{locale}/blog', /\{slug\}|\{id\}/],
  ])('%s:site.json 不合法', async (name, pattern, message) => {
    const repo = variant((edit) => setPattern(edit, 'blog.post', pattern));
    const checked = await validate(`${name} → validate`, repo.dir);
    expect(checked.code).toBe(1);
    expect(findIssue(checked.errors, { file: 'site.json', at: 'types.blog.post.urlPattern', message })).toBeDefined();
    expect(checked.errors.every((issue) => issue.file === 'site.json')).toBe(true);

    const built = await build(`${name} → build production`, repo.dir);
    expect(built.code).toBe(1);
    expect(existsSync(built.out)).toBe(false);
  });

  it('(己)含语言与 id 占位:合法,站内链接按 id 生成', async () => {
    const repo = variant((edit) => {
      setPattern(edit, 'blog.post', '/{locale}/posts/{id}');
      edit.editJson('content/blog/hello-world/item.json', (item) => {
        item['slug'] = 'renamed-slug';
        (item['seo'] as Json)['canonical'] = '/en/posts/hello-world';
      });
    });
    const checked = await validate('己 → validate', repo.dir);
    expect(checked.errors).toEqual([]);
    expect(checked.code).toBe(0);

    const built = await build('己 → build production', repo.dir);
    expect(built.code).toBe(0);
    // quick-start 的正文里有 ref:blog.post:hello-world,解析后的路径用 id 而不是 slug。
    const locales = parseBundleRows('entry_locales', readText(built.out, 'rows/entry_locales.ndjson'));
    const page = locales.find((row) => row.type === 'docs.page' && row.locale === 'en');
    const object = readText(built.out, `objects/${page?.object_sha256 ?? ''}.json`);
    expect(object).toContain('"href":"/en/posts/hello-world"');
    expect(object).not.toContain('renamed-slug');
  });
});
