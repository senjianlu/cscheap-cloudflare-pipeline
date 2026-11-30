// TC-07:编译的拒绝情形——每种都报错并给出行号,不产生输出。
import { existsSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { parseBody } from '../compile/parse.ts';
import { BODY_FIRST_LINE, build, cleanup, mdx, validate, variant } from './repo-fixture.ts';

afterAll(cleanup);

const FILE = 'content/guides/getting-started/en.mdx';
/** 正文前两行是一个合法的二级标题与空行,被测的写法从文件的第 8 行开始。 */
const PREFIX = '## Intro\n\n';
const LINE = BODY_FIRST_LINE + 2;

const cases: [string, string, RegExp, number?][] = [
  ['import', 'import Chart from "./chart.js"', /import \/ export/],
  ['export', 'export const answer = 42', /import \/ export/],
  ['{表达式}(独占一行)', '{1 + 1}', /表达式/],
  ['{表达式}(行内)', 'The answer is {6 * 7}.', /表达式/],
  ['未登记的组件', '<Video src="clip.mp4" />', /未登记的组件/],
  ['组件带未登记的属性', '<Callout type="info" color="red">\n\nText.\n\n</Callout>', /没有登记属性 color/],
  ['组件属性是表达式', '<Callout type="info" title={title}>\n\nText.\n\n</Callout>', /字符串字面量/],
  ['组件用展开属性', '<Callout {...props}>\n\nText.\n\n</Callout>', /展开属性/],
  ['组件属性取值不合法', '<Callout type="loud">\n\nText.\n\n</Callout>', /属性 type 不合法/],
  ['不允许子节点的组件带了子节点', '<EntityCard ref="wiki.site:example-market">text</EntityCard>', /不得有子节点/],
  ['原始 HTML(块级标签)', '<div class="box">raw</div>', /原始 HTML/],
  ['原始 HTML(行内标签)', 'Some <span>inline</span> markup.', /原始 HTML/],
  ['原始 HTML(未闭合的标签)', 'Line one<br>line two', /MDX 语法错误/],
  ['原始 HTML(注释)', '<!-- hidden -->', /MDX 语法错误/],
  ['裸相对链接(相对路径)', 'See [the other page](./other-page.md).', /裸相对链接/],
  ['裸相对链接(站内绝对路径)', 'See [the other page](/en/guides/other).', /裸相对链接/],
  ['其他协议的链接', 'Run [this](javascript:alert(1)).', /裸相对链接|不安全/],
  ['一级标题', '# Page title', /一级标题/],
  ['任务列表', '- [ ] todo\n- [x] done', /任务列表/],
  ['脚注', 'A claim.[^1]\n\n[^1]: The source.', /脚注/],
  ['引用式链接', 'See [the docs][docs].\n\n[docs]: https://example.com/docs', /引用式/],
  ['代码块的未知附加信息', '```js {1,3}\nlet a;\n```', /附加信息/],
  ['图片没有替代文本', '![](./picture.png)', /替代文本/],
  ['不合法的实体引用', 'See [it](ref:unknown.type:thing).', /实体引用不合法/],
  ['错误在更靠后的行', 'Fine.\n\nAlso fine.\n\n{later}', /表达式/, LINE + 4],
];

describe('编译的拒绝情形', () => {
  it.each(cases)('%s', async (name, snippet, message, line = LINE) => {
    const repo = variant((edit) =>
      edit.write(FILE, mdx('Getting started', 'The first steps.', `${PREFIX}${snippet}\n`)),
    );

    const built = await build(`拒绝:${name} → build`, repo.dir);
    expect(built.code).toBe(1);
    const errors = built.errors.filter((issue) => issue.file === FILE);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.at).toBe(`行 ${line}`);
    expect(
      errors.some((issue) => message.test(issue.message)),
      JSON.stringify(errors),
    ).toBe(true);
    expect(built.errors.every((issue) => issue.file === FILE)).toBe(true);
    // 不产生输出。
    expect(existsSync(built.out)).toBe(false);

    // validate 给出同一条错误。
    const checked = await validate(`拒绝:${name} → validate`, repo.dir);
    expect(checked.code).toBe(1);
    expect(checked.errors.filter((issue) => issue.file === FILE)).toEqual(errors);
  });

  it('对照:去掉被拒的写法后同一个仓可以构建', async () => {
    const repo = variant((edit) => edit.write(FILE, mdx('Getting started', 'The first steps.', `${PREFIX}Fine.\n`)));
    const built = await build('对照:合法正文 → build', repo.dir);
    expect(built.errors).toEqual([]);
    expect(built.code).toBe(0);
  });
});

describe('默认拒绝:映射表之外的节点一律报错,不会被静默丢弃', () => {
  it('被拒的正文不产生任何可用的草稿节点之外的输出', () => {
    const parsed = parseBody('Text.\n\n{expression}\n\n<Unknown />\n');
    expect(parsed.problems.map((problem) => problem.line)).toEqual([3, 5]);
  });

  it('行号加上 frontmatter 占用的行数', () => {
    const parsed = parseBody('# Title\n', 5);
    expect(parsed.problems).toEqual([{ line: 6, message: expect.stringContaining('一级标题') as string }]);
  });
});
