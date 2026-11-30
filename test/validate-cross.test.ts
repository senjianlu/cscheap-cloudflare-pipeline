// TC-04:跨单元的公共检查——唯一性、词表、引用可解析、资源引用。
import { createHash } from 'node:crypto';
import { cpSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { elements, readPage, readRows } from './bundle-helpers.ts';
import {
  BODY_FIRST_LINE,
  type RepoEditor,
  build,
  cleanup,
  findIssue,
  mdx,
  png,
  validate,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

type Json = Record<string, unknown>;

const POST = 'content/blog/hello-world';
const POST_ITEM = `${POST}/item.json`;
const UPCOMING = 'content/blog/upcoming';
const UPCOMING_ITEM = `${UPCOMING}/item.json`;
const UPCOMING_MAIN = `${UPCOMING}/en.mdx`;
const SITE_ITEM = 'content/sites/example-market/item.json';
const NAV = 'navigation.json';
const BODY_LINE = `行 ${BODY_FIRST_LINE}`;

/** 把 upcoming 的正文换成一行给定的内容(位于文件第 6 行)。 */
function body(repo: RepoEditor, line: string): void {
  repo.write(UPCOMING_MAIN, mdx('Upcoming post', 'Body under test.', `${line}\n`));
}

function copyUnit(repo: RepoEditor, edit: (item: Json) => void): string {
  const copy = 'content/blog/upcoming-copy';
  cpSync(repo.path(UPCOMING), repo.path(copy), { recursive: true });
  repo.editJson(`${copy}/item.json`, edit);
  return `${copy}/item.json`;
}

function setNavIcon(repo: RepoEditor, icon: unknown): void {
  repo.editJson(NAV, (nav) => {
    ((nav['groups'] as Json[])[0] as Json)['icon'] = icon;
  });
}

describe('跨单元的错误变体:每个都退出 1 并定位到出错文件', () => {
  const cases: [string, (repo: RepoEditor) => void, { file: string; at: string; message?: RegExp }][] = [
    [
      '重复 id',
      (repo) => void copyUnit(repo, (item) => void (item['slug'] = 'upcoming-copy')),
      { file: 'content/blog/upcoming-copy/item.json', at: 'id', message: /重复/ },
    ],
    [
      '重复 slug',
      (repo) => void copyUnit(repo, (item) => void (item['id'] = 'upcoming-copy')),
      { file: 'content/blog/upcoming-copy/item.json', at: 'slug', message: /重复/ },
    ],
    [
      '词表里没有的作者',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['authors'] = ['alice', 'nobody'])),
      { file: UPCOMING_ITEM, at: 'authors.1', message: /nobody/ },
    ],
    [
      '词表里没有的分类',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['category'] = 'unknown-category')),
      { file: UPCOMING_ITEM, at: 'category', message: /unknown-category/ },
    ],
    [
      '词表里没有的标签',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['tags'] = ['guide', 'unknown-tag'])),
      { file: UPCOMING_ITEM, at: 'tags.1', message: /unknown-tag/ },
    ],
    [
      '信封 refs 指向不存在的单元(硬引用)',
      (repo) =>
        repo.editJson(UPCOMING_ITEM, (item) => void (item['refs'] = [{ rel: 'related', target: 'wiki.site:nowhere' }])),
      { file: UPCOMING_ITEM, at: 'refs.0.target', message: /wiki\.site:nowhere/ },
    ],
    [
      '正文链接指向不存在的单元(硬引用)',
      (repo) => body(repo, 'See [nowhere](ref:wiki.guide:nowhere).'),
      { file: UPCOMING_MAIN, at: BODY_LINE, message: /wiki\.guide:nowhere/ },
    ],
    [
      '正文 EntityCard 指向不存在的单元(硬引用)',
      (repo) => body(repo, '<EntityCard ref="docs.page:nowhere" />'),
      { file: UPCOMING_MAIN, at: BODY_LINE, message: /docs\.page:nowhere/ },
    ],
    [
      '导航指向不存在的页',
      (repo) =>
        repo.editJson(NAV, (nav) => void (((nav['groups'] as Json[])[1] as Json)['pages'] = ['blog.post:nowhere'])),
      { file: NAV, at: 'groups.1.pages.0', message: /blog\.post:nowhere/ },
    ],
    [
      '资源文件不存在(信封)',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['seo'] = { ogImage: './missing.png' })),
      { file: UPCOMING_ITEM, at: 'seo.ogImage', message: /不存在/ },
    ],
    [
      '资源文件不存在(仓级路径)',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['data'] = { heroImage: '/assets/missing.png' })),
      { file: UPCOMING_ITEM, at: 'data.heroImage', message: /不存在/ },
    ],
    [
      '资源文件不存在(正文图片)',
      (repo) => body(repo, '![Missing](./missing.png)'),
      { file: UPCOMING_MAIN, at: BODY_LINE, message: /不存在/ },
    ],
    [
      '扩展名不在白名单',
      (repo) => {
        repo.write(`${UPCOMING}/anim.gif`, png(1, 1));
        repo.editJson(UPCOMING_ITEM, (item) => void (item['seo'] = { ogImage: './anim.gif' }));
      },
      { file: UPCOMING_ITEM, at: 'seo.ogImage', message: /白名单/ },
    ],
    [
      '绝对地址的域名不在 assetHosts',
      (repo) =>
        repo.editJson(UPCOMING_ITEM, (item) => void (item['seo'] = { ogImage: 'https://other.example.org/share.png' })),
      { file: UPCOMING_ITEM, at: 'seo.ogImage', message: /assetHosts/ },
    ],
    [
      '正文图片用绝对地址(域名在白名单内也不允许)',
      (repo) => body(repo, '![Remote](https://cdn.example.com/remote.png)'),
      { file: UPCOMING_MAIN, at: BODY_LINE, message: /绝对地址/ },
    ],
    [
      '路径含 ..(信封,单元相对)',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['seo'] = { ogImage: '../hello-world/og.png' })),
      { file: UPCOMING_ITEM, at: 'seo.ogImage' },
    ],
    [
      '路径含 ..(信封,仓级路径)',
      (repo) => repo.editJson(UPCOMING_ITEM, (item) => void (item['seo'] = { ogImage: '/assets/../site.json' })),
      { file: UPCOMING_ITEM, at: 'seo.ogImage' },
    ],
    [
      '路径含 ..(正文图片)',
      (repo) => body(repo, '![Escape](../hello-world/og.png)'),
      { file: UPCOMING_MAIN, at: BODY_LINE, message: /\.\./ },
    ],
    [
      '导航图标用单元相对写法(不带前缀)',
      (repo) => setNavIcon(repo, { image: 'nav.png' }),
      { file: NAV, at: 'groups.0.icon.image' },
    ],
    [
      '导航图标用单元相对写法(./)',
      (repo) => setNavIcon(repo, { image: './assets/nav.png' }),
      { file: NAV, at: 'groups.0.icon.image' },
    ],
  ];

  it.each(cases)('%s', async (name, edit, where) => {
    const result = await validate(name, variant(edit).dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, where), JSON.stringify(result.errors)).toBeDefined();
    // 每个变体只含一种错误:全部错误都在出错的那个单元(或那个仓级文件)里。
    // (重复 slug 会连带报出该单元的页面路径与原单元相同,仍在同一个单元内。)
    const scope = where.file.includes('/') ? where.file.slice(0, where.file.lastIndexOf('/') + 1) : where.file;
    expect(result.errors.filter((issue) => !issue.file.startsWith(scope))).toEqual([]);
  });
});

describe('正例', () => {
  it('指向同步类型的软引用只校验格式:信封、正文、导航里的目标都不必存在', async () => {
    const repo = variant((edit) => {
      edit.editJson(
        UPCOMING_ITEM,
        (item) => void (item['refs'] = [{ rel: 'mentions', target: 'item:skins/No-Such-Item' }]),
      );
      body(
        edit,
        'See [an item](ref:item:skins/Another-Missing%20Item) and the card below.\n\n<EntityCard ref="item:cases/Missing" />',
      );
      edit.editJson(NAV, (nav) => {
        (((nav['groups'] as Json[])[1] as Json)['pages'] as string[]).push('item:skins/Not-Synced');
      });
    });
    const result = await validate('同步类型的软引用', repo.dir);
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
  });

  // 三种资源来源写法(单元相对写成 ./x 与 x 两种拼法),在四个资源字段上各一次。
  const sources: [string, string][] = [
    ['单元相对(./x)', './local.png'],
    ['单元相对(不带前缀)', 'local.png'],
    ['仓级(/assets/x)', '/assets/hero.png'],
    ['白名单域名的 https 地址', 'https://cdn.example.com/images/remote.png'],
  ];
  const fields: [string, string, (item: Json, source: string) => void][] = [
    [
      'icon',
      POST_ITEM,
      (item, source) => void (item['icon'] = { image: source, imageDark: source, width: 16, height: 16 }),
    ],
    ['seo.ogImage', POST_ITEM, (item, source) => void ((item['seo'] as Json)['ogImage'] = source)],
    ['data.heroImage', POST_ITEM, (item, source) => void ((item['data'] as Json)['heroImage'] = source)],
    ['data.logo', SITE_ITEM, (item, source) => void ((item['data'] as Json)['logo'] = source)],
  ];
  const combos = fields.flatMap(([field, file, set]) =>
    sources.map(([form, source]): [string, string, string, (item: Json) => void] => [
      field,
      form,
      file,
      (item) => set(item, source),
    ]),
  );

  it.each(combos)('%s 接受 %s', async (field, form, file, set) => {
    const repo = variant((edit) => {
      edit.write(`${POST}/local.png`, png(3, 3));
      edit.write('content/sites/example-market/local.png', png(3, 3));
      edit.editJson(file, set);
    });
    const result = await validate(`${field} 用 ${form}`, repo.dir);
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
  });

  it.each([
    ['仓级路径', { image: '/assets/nav.png', imageDark: '/assets/nav-dark.png' }],
    [
      '白名单域名的 https 地址',
      {
        image: 'https://cdn.example.com/nav.png',
        imageDark: 'https://cdn.example.com/nav-dark.png',
        width: 24,
        height: 24,
      },
    ],
  ])('导航图标接受%s', async (form, icon) => {
    const result = await validate(`导航图标用${form}`, variant((edit) => setNavIcon(edit, icon)).dir);
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
  });
});

describe('嵌套单元:content/ 下含 item.json 的目录都是单元,子目录里的也是', () => {
  const PARENT = 'content/docs/quick-start';
  const CHILD = `${PARENT}/child`;
  const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
  const parentPicture = png(5, 4, [10, 20, 30]);
  const childPicture = png(7, 6, [40, 50, 60]);

  /** 父子都是单元;各自目录下有一张同名、内容不同的图片,并各自用 ./pic.png 引用。 */
  function nested(extra?: (repo: RepoEditor) => void): RepoEditor {
    return variant((repo) => {
      repo.write(`${PARENT}/pic.png`, parentPicture);
      repo.append(`${PARENT}/en.mdx`, '\n![Parent picture](./pic.png)\n');
      // 父单元的主稿变了,它的译文随之过期;去掉译文,让本场景只关注嵌套。
      repo.remove(`${PARENT}/fr.mdx`);
      const item = repo.json(`${PARENT}/item.json`);
      repo.writeJson(`${CHILD}/item.json`, { ...item, id: 'child-page', slug: 'child-page' });
      repo.write(`${CHILD}/pic.png`, childPicture);
      repo.write(
        `${CHILD}/en.mdx`,
        mdx('Child page', 'A unit nested in another unit.', '![Child picture](./pic.png)\n'),
      );
      extra?.(repo);
    });
  }

  it('父子都进版本包,各自的资源相对各自的单元目录解析,互不串', async () => {
    const repo = nested();
    const checked = await validate('嵌套单元 → validate', repo.dir);
    expect(checked.errors).toEqual([]);
    expect(checked.code).toBe(0);

    const built = await build('嵌套单元 → build production', repo.dir);
    expect(built.code).toBe(0);
    const rows = readRows(built.out);
    const docs = rows.entries.filter((row) => row.type === 'docs.page').map((row) => row.id);
    expect(docs).toEqual(['child-page', 'quick-start']);

    const pictureOf = (id: string): unknown =>
      elements(readPage(built.out, rows, 'docs.page', id, 'en')?.body ?? { type: 'root', children: [] }, 'img')
        .map((image) => image.properties)
        .find((image) => image.alt.endsWith('picture'));
    expect(pictureOf('quick-start')).toEqual({
      src: `/assets/${digest(parentPicture)}/pic.png`,
      alt: 'Parent picture',
      width: 5,
      height: 4,
    });
    expect(pictureOf('child-page')).toEqual({
      src: `/assets/${digest(childPicture)}/pic.png`,
      alt: 'Child picture',
      width: 7,
      height: 6,
    });
    // 同名不同内容:资源清单里是两条。
    expect(
      rows.release_assets
        .filter((asset) => asset.name === 'pic.png')
        .map((asset) => asset.sha256)
        .sort(),
    ).toEqual([digest(parentPicture), digest(childPicture)].sort());
  });

  it('更深一层(父单元的资源子目录里还有单元)同样被发现', async () => {
    const repo = nested((edit) => {
      const item = edit.json(`${CHILD}/item.json`);
      edit.writeJson(`${PARENT}/images/deep/item.json`, { ...item, id: 'deep-page', slug: 'deep-page' });
      edit.write(`${PARENT}/images/deep/en.mdx`, mdx('Deep page', 'Two levels down.', '## Deep\n\nText.\n'));
    });
    const built = await build('三层嵌套 → build production', repo.dir);
    expect(built.code).toBe(0);
    const ids = readRows(built.out).entries.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining(['quick-start', 'child-page', 'deep-page']));
  });

  it('子单元的目录不属于父单元:父单元引用其中的文件被拒', async () => {
    const repo = nested((edit) => edit.append(`${PARENT}/en.mdx`, '\n![Borrowed](./child/pic.png)\n'));
    const result = await validate('父单元引用子单元目录里的文件 → validate', repo.dir);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ file: `${PARENT}/en.mdx` });
    expect(result.errors[0]?.message).toContain('另一个单元');
    expect(result.errors[0]?.message).toContain(CHILD);
  });

  it('嵌套的单元同样受校验:子单元的错误被报出', async () => {
    const repo = nested((edit) => edit.editJson(`${CHILD}/item.json`, (item) => void delete item['slug']));
    const result = await validate('子单元缺必填 → validate', repo.dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: `${CHILD}/item.json`, at: 'slug' })).toBeDefined();
  });
});
