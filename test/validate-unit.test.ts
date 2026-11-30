// TC-03:单文件与单元内的校验——体积、必填、frontmatter、主稿、正文模式。
import { afterAll, describe, expect, it } from 'vitest';
import { SIZE_LIMITS } from '../contract/index.ts';
import { type RepoEditor, addApiUnit, cleanup, findIssue, mdx, png, validate, variant } from './repo-fixture.ts';

afterAll(cleanup);

const UNIT = 'content/blog/upcoming';
const ITEM = `${UNIT}/item.json`;
const MAIN = `${UNIT}/en.mdx`;

function utf8Size(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 在文本末尾补空白,使它恰为 size 字节。 */
function padTo(text: string, size: number): string {
  return text + ' '.repeat(size - utf8Size(text));
}

describe('体积上限:恰等于上限通过,超一字节被拒', () => {
  const sized = (edit: (repo: RepoEditor, extra: number) => void) => (extra: number) =>
    variant((repo) => edit(repo, extra));

  const cases: [string, string, string, (extra: number) => RepoEditor][] = [
    ['item.json', ITEM, '', sized((repo, extra) => repo.write(ITEM, padTo(repo.read(ITEM), SIZE_LIMITS.item + extra)))],
    [
      '正文文件(body)',
      MAIN,
      '',
      // 在正文末尾补换行:原始字节数计入上限,解析结果不变。
      sized((repo, extra) => {
        const text = repo.read(MAIN);
        repo.write(MAIN, text + '\n'.repeat(SIZE_LIMITS.body + extra - utf8Size(text)));
      }),
    ],
    [
      'frontmatter',
      MAIN,
      'frontmatter',
      sized((repo, extra) => {
        // frontmatter 段 = 两行字段 + 一行 YAML 注释;注释补到恰为上限。
        const fields = 'title: "Upcoming post"\ndescription: "Padded front matter."\n# ';
        const padding = 'x'.repeat(SIZE_LIMITS.frontmatter + extra - utf8Size(fields));
        repo.write(MAIN, `---\n${fields}${padding}\n---\n\n## Soon\n\nText.\n`);
      }),
    ],
    [
      '资源文件(asset)',
      ITEM,
      'seo.ogImage',
      sized((repo, extra) => {
        repo.write(`${UNIT}/big.png`, png(2, 2, [1, 2, 3], SIZE_LIMITS.asset + extra));
        repo.editJson(ITEM, (item) => {
          item['seo'] = { ogImage: './big.png' };
        });
      }),
    ],
  ];

  it.each(cases)('%s', async (name, file, at, make) => {
    const atLimit = await validate(`${name} 恰等于上限`, make(0).dir);
    expect(atLimit.errors).toEqual([]);
    expect(atLimit.code).toBe(0);

    const over = await validate(`${name} 超出上限 1 字节`, make(1).dir);
    expect(over.code).toBe(1);
    expect(over.errors).toHaveLength(1);
    expect(over.errors[0]).toMatchObject({ file, at });
    expect(over.errors[0]?.message).toContain('超过体积上限');
  });

  it('frontmatter 的上限按 frontmatter 段的字节数计,与正文文件的上限各自独立', () => {
    expect(SIZE_LIMITS.frontmatter).toBeLessThan(SIZE_LIMITS.body);
    expect(SIZE_LIMITS.body).toBe(512 * 1024);
    expect(SIZE_LIMITS.asset).toBe(5 * 1024 * 1024);
  });
});

describe('单文件与单元内的错误变体', () => {
  const cases: [string, (repo: RepoEditor) => void, { file: string; at: string; message?: RegExp }][] = [
    [
      '缺必填(item.json 没有 slug)',
      (repo) => repo.editJson(ITEM, (item) => delete item['slug']),
      { file: ITEM, at: 'slug' },
    ],
    [
      '缺必填(frontmatter 没有 title)',
      (repo) => repo.write(MAIN, '---\ndescription: "No title."\n---\n\n## Soon\n\nText.\n'),
      { file: MAIN, at: 'frontmatter.title' },
    ],
    [
      'frontmatter 非法(不是合法的 YAML)',
      (repo) => repo.write(MAIN, '---\ntitle: "Unclosed\ndescription: [\n---\n\n## Soon\n\nText.\n'),
      { file: MAIN, at: 'frontmatter', message: /YAML/ },
    ],
    [
      'frontmatter 非法(未知字段)',
      (repo) => repo.write(MAIN, mdx('Upcoming post', 'Extra key.', '## Soon\n\nText.\n', 'layout: "wide"\n')),
      { file: MAIN, at: 'frontmatter' },
    ],
    [
      'frontmatter 非法(主稿带 sourceDigest)',
      (repo) =>
        repo.write(MAIN, mdx('Upcoming post', 'Digest.', '## Soon\n\nText.\n', `sourceDigest: "${'a'.repeat(64)}"\n`)),
      { file: MAIN, at: 'frontmatter.sourceDigest' },
    ],
    [
      'frontmatter 非法(文件没有 frontmatter)',
      (repo) => repo.write(MAIN, '## Soon\n\nText.\n'),
      { file: MAIN, at: '行 1', message: /frontmatter/ },
    ],
    ['缺主稿', (repo) => repo.remove(MAIN), { file: MAIN, at: '', message: /缺少主稿/ }],
    [
      'required 类型正文为空',
      (repo) => repo.write(MAIN, '---\ntitle: "Upcoming post"\ndescription: "Empty body."\n---\n\n  \n'),
      { file: MAIN, at: 'body', message: /不得为空/ },
    ],
    [
      'generated 类型带正文文件',
      (repo) => void addApiUnit(repo, { stage: 'draft', withBody: true }),
      { file: 'content/api/list-markets/en.mdx', at: '', message: /不得带正文文件/ },
    ],
  ];

  it.each(cases)('%s', async (name, edit, where) => {
    const result = await validate(name, variant(edit).dir);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(findIssue(result.errors, where), JSON.stringify(result.errors)).toBeDefined();
  });

  it('一个仓内同时含三种错误:一次报出三条', async () => {
    const repo = variant((edit) => {
      edit.editJson(ITEM, (item) => delete item['slug']);
      edit.write(
        'content/guides/getting-started/en.mdx',
        '---\ndescription: "No title."\n---\n\n## First steps\n\nText.\n',
      );
      edit.write('content/docs/quick-start/fr.mdx', '---\ntitle: "Unclosed\ndescription: [\n---\n\n## Requête\n');
    });
    const result = await validate('同时含三种错误', repo.dir);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(3);
    expect(findIssue(result.errors, { file: ITEM, at: 'slug' })).toBeDefined();
    expect(
      findIssue(result.errors, { file: 'content/guides/getting-started/en.mdx', at: 'frontmatter.title' }),
    ).toBeDefined();
    expect(findIssue(result.errors, { file: 'content/docs/quick-start/fr.mdx', at: 'frontmatter' })).toBeDefined();
  });
});

describe('generated 类型', () => {
  it('不带正文文件的合法 generated 单元通过 validate(「主稿存在」不适用)', async () => {
    const repo = variant((edit) => void addApiUnit(edit, { stage: 'published' }));
    const result = await validate('合法的 generated 单元', repo.dir);
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
  });

  it('generated 单元仍受公共检查约束(词表里没有的标签)', async () => {
    const repo = variant((edit) => {
      const dir = addApiUnit(edit, { stage: 'published' });
      edit.editJson(`${dir}/item.json`, (item) => {
        item['tags'] = ['missing-tag'];
      });
    });
    const result = await validate('generated 单元的词表引用', repo.dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: 'content/api/list-markets/item.json', at: 'tags.0' })).toBeDefined();
  });
});
