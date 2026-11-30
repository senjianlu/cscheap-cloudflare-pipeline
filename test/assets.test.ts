// TC-10:资源——引用替换为最终路径、资源清单的归并、位图宽高、svg 检查。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { svgRejection } from '../compile/assets.ts';
import { ASSET_REF_PATTERN, bundleAssetPath } from '../contract/index.ts';
import { type BundleRows, elements, readPage, readRows } from './bundle-helpers.ts';
import { VALID_REPO, build, cleanup, findIssue, listFiles, readManifest, variant } from './repo-fixture.ts';

afterAll(cleanup);

let out: string;
let rows: BundleRows;

beforeAll(async () => {
  const built = await build('合法仓 → build production', VALID_REPO);
  expect(built.code).toBe(0);
  out = built.out;
  rows = readRows(out);
});

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const source = (path: string): Buffer => readFileSync(join(VALID_REPO, ...path.split('/')));
/** 源文件定稿后应有的引用(字节不改写,摘要即源文件的摘要)。 */
const refOf = (path: string): string => `/assets/${sha256(source(path))}/${path.slice(path.lastIndexOf('/') + 1)}`;

const POST = 'content/blog/hello-world';
const SITE = 'content/sites/example-market';

describe('引用全部替换为最终路径', () => {
  it('信封里的资源字段:seo.ogImage、icon、data.heroImage、data.logo', () => {
    const post = rows.entries.find((row) => row.id === 'hello-world');
    expect(post?.meta.ogImage).toBe(refOf(`${POST}/og.png`));
    expect(post?.data['heroImage']).toBe(refOf('assets/hero.png'));

    const site = rows.entries.find((row) => row.id === 'example-market');
    expect(site?.data['logo']).toBe(refOf(`${SITE}/logo.svg`));
    // 图标的仓内图片换成最终路径;白名单域名的绝对地址原样保留。
    expect(site?.meta.icon).toEqual({
      image: refOf(`${SITE}/icon.png`),
      imageDark: 'https://cdn.example.com/icons/example-market-dark.png',
      width: 16,
      height: 16,
    });
  });

  it('导航分组的 image 与 imageDark(版本包 nav 行里的图标)', () => {
    expect(rows.nav).toHaveLength(2);
    for (const row of rows.nav) {
      expect(row.tree[0]?.icon).toEqual({
        image: refOf('assets/nav.png'),
        imageDark: refOf('assets/nav-dark.png'),
      });
      expect(row.tree[1]?.icon).toBe('newspaper');
    }
  });

  it('正文图片:单元内图片与仓级图片;位图宽高写入 img,svg 没有宽高', () => {
    const post = readPage(out, rows, 'blog.post', 'hello-world', 'en');
    const docs = readPage(out, rows, 'docs.page', 'quick-start', 'en');
    if (post === undefined || docs === undefined) throw new Error('缺少页对象');
    expect(elements(post.body, 'img').map((image) => image.properties)).toEqual([
      { src: refOf(`${POST}/og.png`), alt: 'Share image', width: 4, height: 3 },
      { src: refOf(`${POST}/images/cover.png`), alt: 'Cover', title: 'Cover image', width: 2, height: 2 },
    ]);
    expect(elements(docs.body, 'img').map((image) => image.properties)).toEqual([
      { src: refOf('assets/diagram.svg'), alt: 'Diagram' },
    ]);
  });

  it('包内没有残留的原始写法:行与页对象里出现的仓内资源都是 /assets/<sha256>/<文件名>', () => {
    const texts = listFiles(out)
      .filter((path) => path.startsWith('rows/') || path.startsWith('objects/'))
      .map((path) => readFileSync(join(out, ...path.split('/')), 'utf8'))
      .join('\n');
    for (const raw of [
      './og.png',
      '"src":"og.png"',
      './images/cover.png',
      '/assets/hero.png',
      '"logo":"logo.svg"',
      './icon.png',
    ]) {
      expect(texts).not.toContain(raw);
    }
    const refs = texts.match(/\/assets\/[^"]+/g) ?? [];
    expect(refs.length).toBeGreaterThan(8);
    for (const ref of refs) expect(ref).toMatch(ASSET_REF_PATTERN);
  });
});

describe('资源清单 release_assets', () => {
  const used = [
    `${POST}/og.png`,
    `${POST}/images/cover.png`,
    'assets/hero.png',
    'assets/nav.png',
    'assets/nav-dark.png',
    'assets/diagram.svg',
    `${SITE}/logo.svg`,
    `${SITE}/icon.png`,
  ];

  it('每个被引用的资源都在清单里,其字节与 assets/ 下的文件、与源文件都一致', () => {
    const manifest = readManifest(out);
    for (const path of used) {
      const bytes = source(path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      const row = rows.release_assets.find((asset) => asset.sha256 === sha256(bytes) && asset.name === name);
      expect(row, path).toBeDefined();
      expect(row?.size).toBe(bytes.byteLength);

      const inBundle = bundleAssetPath(sha256(bytes), name);
      const copied = readFileSync(join(out, ...inBundle.split('/')));
      expect(copied.equals(bytes)).toBe(true);
      // 与版本包清单里该文件的摘要一致。
      expect(manifest.files.find((file) => file.path === inBundle)).toEqual({
        path: inBundle,
        sha256: sha256(bytes),
        size: bytes.byteLength,
      });
    }
    expect(rows.release_assets).toHaveLength(used.length);
    expect(listFiles(out).filter((path) => path.startsWith('assets/'))).toHaveLength(used.length);
  });

  it('同一文件被多处引用只有一条记录(og.png:seo.ogImage 与正文图片)', () => {
    expect(rows.release_assets.filter((asset) => asset.name === 'og.png')).toHaveLength(1);
  });

  it('内容相同而文件名不同的两个文件有两条记录(hero.png 与 cover.png)', () => {
    expect(source('assets/hero.png').equals(source(`${POST}/images/cover.png`))).toBe(true);
    const digest = sha256(source('assets/hero.png'));
    expect(rows.release_assets.filter((asset) => asset.sha256 === digest).map((asset) => asset.name)).toEqual([
      'cover.png',
      'hero.png',
    ]);
  });

  it('没有被引用的资源不进包', async () => {
    const repo = variant((edit) => edit.write('assets/unused.png', source('assets/nav.png')));
    const built = await build('多一个未被引用的资源 → build', repo.dir);
    expect(built.code).toBe(0);
    expect(readRows(built.out).release_assets).toHaveLength(used.length);
  });
});

describe('svg 只检查不改写', () => {
  const wrap = (inner: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${inner}</svg>\n`;
  const rejected: [string, string, RegExp][] = [
    ['<script', wrap('<script>alert(1)</script>'), /script/],
    ['事件属性', wrap('<rect width="10" height="10" onload="alert(1)"/>'), /事件属性/],
    ['<foreignObject', wrap('<foreignObject width="10" height="10"><p>html</p></foreignObject>'), /foreignObject/],
    ['指向外部的引用', wrap('<image href="https://example.org/tracker.png" width="10" height="10"/>'), /外部/],
  ];

  it('合法 svg 通过,字节原样进包(含 # 开头的内部引用)', () => {
    expect(svgRejection(source('assets/diagram.svg'))).toBeUndefined();
    expect(svgRejection(source(`${SITE}/logo.svg`))).toBeUndefined();
    expect(source(`${SITE}/logo.svg`).toString()).toContain('href="#dot"');
  });

  it.each(rejected)('含 %s 的 svg 被拒:build 退出 1,不写输出', async (name, content, message) => {
    expect(svgRejection(Buffer.from(content))).toMatch(message);
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`违规 svg(${name})→ build`, repo.dir);
    expect(built.code).toBe(1);
    expect(built.errors).toHaveLength(1);
    expect(findIssue(built.errors, { file: 'content/docs/quick-start/en.mdx', message })).toBeDefined();
    expect(built.errors[0]?.message).toContain('assets/diagram.svg');
    expect(existsSync(built.out)).toBe(false);
  });

  // 指向外部的引用的另一种写法:样式与表现属性里的 url(…)。
  const externalUrls: [string, string][] = [
    ['表现属性 fill', wrap('<rect width="10" height="10" fill="url(https://example.org/paint.svg#gradient)"/>')],
    ['表现属性 filter(相对路径的外部文件)', wrap('<rect width="10" height="10" filter="url(filters.svg#blur)"/>')],
    ['style 属性', wrap('<rect width="10" height="10" style="fill: url( \'https://example.org/p.svg#g\' )"/>')],
    ['style 属性(双引号内用单引号)', wrap('<rect style="mask:url(\'//example.org/m.svg#m\')"/>')],
    [
      '<style> 元素',
      wrap('<style>rect { fill: URL("https://example.org/p.svg#g"); }</style><rect width="10" height="10"/>'),
    ],
    ['@import url(…)', wrap('<style>@import url(https://example.org/theme.css);</style>')],
    ['@import 双引号地址', wrap('<style>@import "https://example.org/theme.css";</style>')],
    ['@import 单引号地址', wrap("<style>@import 'https://example.org/theme.css';</style>")],
    ['@import 相对地址(大写)', wrap('<style>@IMPORT "theme.css";</style>')],
    ['@import 在带属性的 <style> 块里', wrap('<style type="text/css">\n  @import "theme.css";\n</style>')],
    ['@import 在 style 属性里', wrap('<rect width="10" height="10" style="@import \'theme.css\'; fill: #369"/>')],
    ['文字与 <style> 块里都有 @import', wrap('<text x="1" y="8">@import</text><style>@import "theme.css";</style>')],
  ];

  it.each(externalUrls)('样式里指向外部的引用被拒:%s', async (name, content) => {
    expect(svgRejection(Buffer.from(content))).toMatch(/外部/);
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`违规 svg(url:${name})→ build`, repo.dir);
    expect(built.code).toBe(1);
    expect(findIssue(built.errors, { file: 'content/docs/quick-start/en.mdx', message: /外部/ })).toBeDefined();
    expect(existsSync(built.out)).toBe(false);
  });

  it.each([
    [
      '表现属性里的内部引用',
      '<defs><linearGradient id="g"><stop offset="0" stop-color="#369"/></linearGradient></defs><rect width="10" height="10" fill="url(#g)"/>',
    ],
    [
      '带引号与空白的内部引用',
      '<defs><filter id="blur"><feGaussianBlur stdDeviation="1"/></filter></defs><rect width="10" height="10" style="filter: url( \'#blur\' )"/>',
    ],
    ['文字里的 @import 字样(<text>)', '<text x="1" y="8">@import</text>'],
    [
      '标题、描述与文字里的 @import 写法',
      '<title>@import "theme.css";</title><desc>How the @import rule works</desc><text x="1" y="8">@import \'a.css\';</text>',
    ],
    ['文字里有 @import,另有不含它的 <style> 块', '<style>text { fill: #369; }</style><text x="1" y="8">@import</text>'],
    [
      '不含 @import 的 <style> 块',
      '<style>rect { fill: #369; stroke: #000; stroke-width: 1; } .important { opacity: 0.5; }</style><rect class="important" width="10" height="10"/>',
    ],
    [
      '<style> 元素里的内部引用',
      '<defs><clipPath id="c"><rect width="5" height="5"/></clipPath></defs><style>rect { clip-path: url("#c"); }</style><rect width="10" height="10"/>',
    ],
  ])('不指向外部的样式放行:%s', async (name, inner) => {
    const content = wrap(inner);
    expect(svgRejection(Buffer.from(content))).toBeUndefined();
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`合法 svg(${name})→ build`, repo.dir);
    expect(built.errors).toEqual([]);
    expect(built.code).toBe(0);
  });

  // 指向外部的引用只在它起作用的位置找:href 看标签属性,url(…) 看 <style> 块、style 属性与表现属性的值。
  it.each([
    ['<text> 里的 url(x) 与 href=x 字样', '<text x="1" y="8">Use url(x) or href=x here</text>'],
    [
      '<title>、<desc> 里的外部地址字样',
      '<title>href="https://example.com/a.svg"</title><desc>fill: url(https://example.com/p.svg#g)</desc>',
    ],
    [
      '<text> 里的字样,另有内部引用的属性',
      '<use href="#dot"/><text x="1" y="8">href=other.svg url(other.svg#x)</text>',
    ],
    [
      '<tspan> 里的 url(…) 字样',
      '<text x="1" y="8"><tspan>background: url("https://example.com/x.png")</tspan></text>',
    ],
  ])('图里的文字不算指向外部的引用:%s', async (name, inner) => {
    const content = wrap(inner);
    expect(svgRejection(Buffer.from(content))).toBeUndefined();
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`合法 svg(文字:${name})→ build`, repo.dir);
    expect(built.errors).toEqual([]);
    expect(built.code).toBe(0);
  });

  it.each([
    [
      '属性里的外部 href(图里另有同样字样的文字)',
      wrap('<text>href=x</text><image href="https://example.com/t.png"/>'),
      /href/,
    ],
    ['单引号的外部 href', wrap("<use href='other.svg#icon'/>"), /href/],
    ['表现属性里的外部 url(…)(图里另有文字)', wrap('<text>url(x)</text><rect fill="url(paint.svg#g)"/>'), /url/],
    ['style 属性里的外部 url(…)', wrap('<rect style="filter:url(https://example.com/f.svg#b)"/>'), /url/],
    ['<style> 块里的外部 url(…)', wrap('<style>rect { mask: url(m.svg#m); }</style><text>plain</text>'), /url/],
  ])('属性与样式里指向外部的引用仍被拒:%s', async (name, content, message) => {
    expect(svgRejection(Buffer.from(content))).toMatch(/外部/);
    expect(svgRejection(Buffer.from(content))).toMatch(message);
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`违规 svg(位置:${name})→ build`, repo.dir);
    expect(built.code).toBe(1);
    expect(existsSync(built.out)).toBe(false);
  });

  it.each([
    ['xlink:href 指向外部', wrap('<use xlink:href="other.svg#icon"/>')],
    ['大写的 <SCRIPT', wrap('<SCRIPT>x</SCRIPT>')],
  ])('同一类情形的其他写法也被拒:%s', (name, content) => {
    expect(svgRejection(Buffer.from(content))).toBeDefined();
  });

  // 0.2.0 起:href 与 url(…) 的值以 data: 开头(内嵌数据,设计工具导出的 svg 常内嵌位图)不算指向外部。
  const PNG_DATA =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  it.each([
    ['href 为 data: 内嵌位图', `<image href="${PNG_DATA}" width="10" height="10"/>`],
    ['xlink:href 为 data: 内嵌位图(单引号)', `<image xlink:href='${PNG_DATA}' width="10" height="10"/>`],
    ['表现属性 url(…) 为 data:', '<rect width="10" height="10" fill="url(data:image/svg+xml;base64,AAAA)"/>'],
    ['style 属性 url(…) 为带引号的 data:', `<rect width="10" height="10" style="fill: url( '${PNG_DATA}' )"/>`],
    ['<style> 块 url(…) 为 DATA:(大写)', `<style>rect { fill: url("DATA:image/png;base64,AAAA"); }</style><rect/>`],
  ])('内嵌位图放行:%s', async (name, inner) => {
    const content = wrap(inner);
    expect(svgRejection(Buffer.from(content))).toBeUndefined();
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`合法 svg(data:${name})→ build`, repo.dir);
    expect(built.errors).toEqual([]);
    expect(built.code).toBe(0);
  });

  it.each([
    ['href 指向外部地址', `<image href="https://example.com/a.png"/>`, /href/],
    ['data: 内嵌位图之外另有外部 href', `<image href="${PNG_DATA}"/><image href="https://example.com/a.png"/>`, /href/],
    ['data: 内嵌位图之外另有外部 url(…)', `<image href="${PNG_DATA}"/><rect fill="url(paint.svg#g)"/>`, /url/],
    ['data 不作协议(相对路径 data/x.png)', '<image href="data/x.png"/>', /href/],
  ])('指向外部地址的图仍被拒:%s', async (name, inner, message) => {
    const content = wrap(inner);
    expect(svgRejection(Buffer.from(content))).toMatch(message);
    const repo = variant((edit) => edit.write('assets/diagram.svg', content));
    const built = await build(`违规 svg(data:${name})→ build`, repo.dir);
    expect(built.code).toBe(1);
    expect(existsSync(built.out)).toBe(false);
  });
});
