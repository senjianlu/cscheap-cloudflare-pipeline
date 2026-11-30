// TC-08:编译合法正文——产物通过契约的 AST 校验,标题、代码块、组件、图片、链接、目录与引用边都符合规则。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseBody } from '../compile/parse.ts';
import {
  ASSET_REF_PATTERN,
  type CodeBlockNode,
  type PageObject,
  Root,
  StructuredData,
  Toc,
} from '../contract/index.ts';
import { type BundleRows, allNodes, elements, readPage, readRows, textOf } from './bundle-helpers.ts';
import { VALID_REPO, build, cleanup } from './repo-fixture.ts';

afterAll(cleanup);

let rows: BundleRows;
let page: PageObject;

beforeAll(async () => {
  const built = await build('合法仓 → build production', VALID_REPO);
  expect(built.code).toBe(0);
  rows = readRows(built.out);
  const loaded = readPage(built.out, rows, 'blog.post', 'hello-world', 'en');
  if (loaded === undefined) throw new Error('缺少 blog.post:hello-world 的英文页对象');
  page = loaded;
});

describe('合法正文的编译产物(blog.post:hello-world,en)', () => {
  it('通过契约的 AST、目录与结构化文本校验', () => {
    expect(Root.safeParse(page.body).success).toBe(true);
    expect(Toc.safeParse(page.toc).success).toBe(true);
    expect(StructuredData.safeParse(page.structuredData).success).toBe(true);
    expect(page).toMatchObject({ schemaVersion: 1, type: 'blog.post', id: 'hello-world', locale: 'en' });
  });

  it('标题生成稳定的 id,同页重复的标题 id 互不相同', () => {
    const headings = elements(page.body, 'h2');
    expect(headings.map((heading) => [textOf(heading), heading.properties.id])).toEqual([
      ['Overview', 'overview'],
      ['Details', 'details'],
      ['Details', 'details-1'],
    ]);
    expect(new Set(headings.map((heading) => heading.properties.id)).size).toBe(headings.length);
  });

  it('目录、结构化文本与标题一致', () => {
    const headings = elements(page.body, 'h2');
    expect(page.toc).toEqual(
      headings.map((heading) => ({ title: textOf(heading), url: `#${heading.properties.id}`, depth: 2 })),
    );
    expect(page.structuredData.headings).toEqual(
      headings.map((heading) => ({ id: heading.properties.id, content: textOf(heading) })),
    );
    const ids = new Set(headings.map((heading) => heading.properties.id));
    for (const content of page.structuredData.contents) {
      if (content.heading !== undefined) expect(ids.has(content.heading)).toBe(true);
    }
    // 第一个标题之前的段落没有 heading;行内代码带反引号;重复标题下的段落归到第二个 id。
    expect(page.structuredData.contents[0]).toEqual({
      content: 'Intro paragraph with strong, emphasis, deleted text and `inline code`.',
    });
    expect(page.structuredData.contents).toContainEqual({ heading: 'details-1', content: 'Repeated heading.' });
  });

  it('行内格式、列表与表格', () => {
    const tags = (name: string): number =>
      allNodes(page.body).filter((node) => node.type === 'element' && node.tagName === name).length;
    expect([tags('strong'), tags('em'), tags('del'), tags('blockquote'), tags('hr')]).toEqual([1, 1, 1, 1, 1]);
    const [list] = elements(page.body, 'ul');
    expect(list?.children.map(textOf)).toEqual(['First point', 'Second point with code']);
    // 紧凑列表的 li 里直接是行内内容,没有 <p>。
    expect(list?.children.every((item) => item.type === 'element' && item.tagName === 'li')).toBe(true);
    expect(elements(page.body, 'li').some((item) => item.children.some((child) => textOf(child) === 'code'))).toBe(
      true,
    );
    const [ordered] = elements(page.body, 'ol');
    expect(ordered?.properties).toBeUndefined();
    expect(ordered?.children.map(textOf)).toEqual(['Step one', 'Step two']);

    const [table] = elements(page.body, 'table');
    expect(table?.children.map((section) => (section.type === 'element' ? section.tagName : ''))).toEqual([
      'thead',
      'tbody',
    ]);
    expect(elements(page.body, 'th').map((cell) => [textOf(cell), cell.properties?.align])).toEqual([
      ['Name', 'left'],
      ['Value', 'right'],
    ]);
    expect(elements(page.body, 'td').map((cell) => [textOf(cell), cell.properties?.align])).toEqual([
      ['a', 'left'],
      ['1', 'right'],
    ]);
  });

  it('代码块:已知语言有双主题调色板且下标合法,未知语言按纯文本', () => {
    const blocks = allNodes(page.body).filter((node): node is CodeBlockNode => node.type === 'codeBlock');
    expect(blocks.map((block) => block.lang)).toEqual(['js', 'unknownlang']);
    const [known, unknown] = blocks;
    if (known === undefined || unknown === undefined) throw new Error('缺少代码块');

    expect(known.title).toBe('example.js');
    expect(known.colors.length).toBeGreaterThan(1);
    for (const color of known.colors) {
      expect(color.light).toMatch(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/);
      expect(color.dark).toMatch(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/);
    }
    const indexes = known.lines.flat().map(([, index]) => index);
    expect(indexes.every((index) => Number.isInteger(index) && index >= -1 && index < known.colors.length)).toBe(true);
    expect(new Set(indexes.filter((index) => index >= 0)).size).toBe(known.colors.length);
    expect(known.lines.map((line) => line.map(([text]) => text).join(''))).toEqual([
      'const answer = 42;',
      'console.log(answer);',
    ]);

    expect(unknown.colors).toEqual([]);
    expect(unknown.title).toBeUndefined();
    expect(unknown.lines).toEqual([[['plain text here', -1]]]);
  });

  it('组件:Callout 带属性与子节点,EntityCard 带引用且没有子节点', () => {
    const components = allNodes(page.body).filter((node) => node.type === 'component');
    expect(components.map((node) => node.name)).toEqual(['Callout', 'EntityCard']);
    const [callout, card] = components;
    expect(callout?.props).toEqual({ type: 'info', title: 'Note' });
    expect(callout?.children.map(textOf)).toEqual(['Inside a callout.']);
    expect(card?.props).toEqual({ ref: 'wiki.site:example-market' });
    expect(card?.children).toEqual([]);
  });

  it('图片:地址换成定稿后的资源引用,位图带宽高', () => {
    const images = elements(page.body, 'img').map((image) => image.properties);
    expect(images.map((image) => [image.alt, image.title, image.width, image.height])).toEqual([
      ['Share image', undefined, 4, 3],
      ['Cover', 'Cover image', 2, 2],
    ]);
    for (const image of images) expect(image.src).toMatch(ASSET_REF_PATTERN);
    expect(images[0]?.src.endsWith('/og.png')).toBe(true);
    expect(images[1]?.src.endsWith('/cover.png')).toBe(true);
  });

  it('三种链接:ref: 到 Git 类型解析为站内路径,到同步类型原样保留;锚点与外链原样保留', () => {
    const links = elements(page.body, 'a').map((link) => [textOf(link), link.properties.href, link.properties.title]);
    expect(links).toEqual([
      ['market entry', '/en/sites/example-market', undefined],
      ['item', 'ref:item:skins/Example-Item_1', undefined],
      ['external page', 'https://example.com/page', 'Example'],
      ['mail', 'mailto:hello@example.com', undefined],
      ['details', '#details', undefined],
    ]);
  });
});

describe('引用边:按 links 表的完整主键归并', () => {
  it('同一目标在正文里被引用两次、在 refs 里重复两次并以另一种 rel 再出现一次:共三条边', () => {
    // wiki.guide:getting-started 的正文用链接与 EntityCard 各引用一次 wiki.site:example-market;
    // 信封 refs 里 about 出现两次、related 出现一次。
    const edges = rows.links.filter(
      (row) =>
        row.source_type === 'wiki.guide' &&
        row.source_id === 'getting-started' &&
        row.target_type === 'wiki.site' &&
        row.target_key === 'example-market',
    );
    expect(edges.map((row) => [row.source_locale, row.rel]).sort()).toEqual([
      ['', 'about'],
      ['', 'related'],
      ['en', 'mentions'],
    ]);
  });

  it('样本自检:该目标在正文里确实出现两次,在 refs 里确实出现三次', async () => {
    const { readFileSync } = await import('node:fs');
    const dir = `${VALID_REPO}/content/guides/getting-started`;
    const body = readFileSync(`${dir}/en.mdx`, 'utf8');
    const parsed = parseBody(body.slice(body.indexOf('\n---\n') + 5));
    expect(parsed.problems).toEqual([]);
    expect(parsed.refs.filter((ref) => ref.type === 'wiki.site' && ref.key === 'example-market')).toHaveLength(2);
    const item = JSON.parse(readFileSync(`${dir}/item.json`, 'utf8')) as { refs: { rel: string; target: string }[] };
    expect(item.refs.map((ref) => ref.rel)).toEqual(['about', 'about', 'related']);
    expect(item.refs.every((ref) => ref.target === 'wiki.site:example-market')).toBe(true);
  });

  it('指向同步类型的引用也记为引用边', () => {
    expect(rows.links).toContainEqual({
      source_type: 'blog.post',
      source_id: 'hello-world',
      source_locale: 'en',
      target_type: 'item',
      target_key: 'skins/Example-Item_1',
      rel: 'mentions',
    });
  });
});

describe('解析细节', () => {
  it('松散列表保留段落,有序列表的起始编号不是 1 时写入 start', () => {
    const parsed = parseBody('3. first\n\n   more\n4. second\n');
    expect(parsed.problems).toEqual([]);
    expect(parsed.root.children).toEqual([
      {
        type: 'element',
        tagName: 'ol',
        properties: { start: 3 },
        children: [
          {
            type: 'element',
            tagName: 'li',
            children: [
              { type: 'element', tagName: 'p', children: [{ type: 'text', value: 'first' }] },
              { type: 'element', tagName: 'p', children: [{ type: 'text', value: 'more' }] },
            ],
          },
          {
            type: 'element',
            tagName: 'li',
            children: [{ type: 'element', tagName: 'p', children: [{ type: 'text', value: 'second' }] }],
          },
        ],
      },
    ]);
    expect(Root.safeParse(parsed.root).success).toBe(true);
  });

  it('标题文字无法生成 id 时用占位 id,仍互不相同', () => {
    const parsed = parseBody('## ???\n\n## !!!\n');
    expect(parsed.toc.map((entry) => entry.url)).toEqual(['#section', '#section-1']);
  });
});
