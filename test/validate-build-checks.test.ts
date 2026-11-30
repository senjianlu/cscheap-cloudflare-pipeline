// validate 覆盖构建期检查(0.2.0):对每个频道在内存里完整构建一次(不写盘),把 svg 内容、位图宽高、页对象体积这类
// 原本只有 build 才报的错误并入同一份清单。合法仓仍退出 0,--json 输出的形状不变;进入频道的 generated 类型保持现状。
import { afterAll, describe, expect, it } from 'vitest';
import {
  type RepoEditor,
  VALID_REPO,
  addApiUnit,
  build,
  cleanup,
  listFiles,
  mdx,
  runCli,
  validate,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

const DOCS_EN = 'content/docs/quick-start/en.mdx';
const GUIDE_EN = 'content/guides/getting-started/en.mdx';
const POST_EN = 'content/blog/hello-world/en.mdx';

/** 运行 validate,并断言它没有改动、也没有新增仓里的任何文件。 */
async function validateWithoutWrites(scenario: string, repo: RepoEditor) {
  const before = listFiles(repo.dir);
  const result = await validate(scenario, repo.dir);
  expect(listFiles(repo.dir)).toEqual(before);
  return result;
}

describe('只有构建时才能发现的问题,validate 现在也报', () => {
  it('违规的 svg:退出 1,指出引用它的正文文件与资源路径(两个频道的同一条问题只报一次)', async () => {
    const repo = variant((edit) =>
      edit.write('assets/diagram.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>\n'),
    );
    const result = await validateWithoutWrites('违规 svg → validate', repo);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.file).toBe(DOCS_EN);
    expect(result.errors[0]?.message).toContain('资源 assets/diagram.svg');
    expect(result.errors[0]?.message).toContain('<script>');
  });

  it('页对象超过 256 KiB(原始正文未超限):退出 1,指出正文文件', async () => {
    // 段落文字在页对象里出现两次(正文与搜索用文本):140 KiB 的段落使页对象超过 256 KiB,原始正文仍低于 512 KiB。
    const repo = variant((edit) =>
      edit.write(GUIDE_EN, mdx('Getting started', 'The first steps.', `## Big\n\n${'a'.repeat(140 * 1024)}\n`)),
    );
    const result = await validateWithoutWrites('页对象超限 → validate', repo);
    expect(result.code).toBe(1);
    expect(result.errors.map((issue) => issue.file)).toEqual([GUIDE_EN]);
    expect(result.errors[0]?.message).toContain('编译后的页对象超过体积上限');
  });

  it('位图读不出宽高:退出 1,指出正文文件里的那一行', async () => {
    const repo = variant((edit) => edit.write('content/blog/hello-world/images/cover.png', 'not a png'));
    const result = await validateWithoutWrites('位图读不出宽高 → validate', repo);
    expect(result.code).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.file).toBe(POST_EN);
    expect(result.errors[0]?.at).toMatch(/^行 \d+$/);
    expect(result.errors[0]?.message).toContain('无法读出图片的宽高');
  });

  it('文本模式同样列出这些错误', async () => {
    const repo = variant((edit) => edit.write('content/blog/hello-world/images/cover.png', 'not a png'));
    const result = await runCli('位图读不出宽高 → validate(文本模式)', ['validate', repo.dir]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`错误 ${POST_EN} [行`);
    expect(result.stdout).toContain('校验未通过:1 个错误');
  });
});

describe('合法仓', () => {
  it('退出 0,不写任何文件;--json 输出的形状与之前一致', async () => {
    const before = listFiles(VALID_REPO);
    const result = await runCli('合法仓 → validate --json', ['validate', VALID_REPO, '--json']);
    expect(listFiles(VALID_REPO)).toEqual(before);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['ok', 'errors', 'warnings', 'issues']);
    expect(parsed).toMatchObject({ ok: true, errors: 0, warnings: 1 });
    for (const issue of parsed['issues'] as Record<string, unknown>[]) {
      expect(Object.keys(issue)).toEqual(['severity', 'file', 'at', 'message']);
    }
  });
});

describe('进入频道的 generated 类型(docs.api)保持现状', () => {
  it('validate 不因内存构建而报「尚不支持」;build 的拒绝不变', async () => {
    const repo = variant((edit) => addApiUnit(edit, { stage: 'published' }));
    const checked = await validate('已发布的 docs.api → validate', repo.dir);
    expect(checked.errors).toEqual([]);
    expect(checked.code).toBe(0);
    const built = await build('已发布的 docs.api → build production', repo.dir);
    expect(built.code).toBe(1);
    expect(built.errors.map((issue) => issue.message)).toEqual([
      '频道 production:尚不支持构建正文由描述文件生成的类型(docs.api)',
    ]);
  });
});
