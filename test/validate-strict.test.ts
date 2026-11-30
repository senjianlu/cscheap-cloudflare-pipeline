// validate --strict(0.2.0):只把「译文过期」这一种警告升级为失败(退出 1,清单里该条仍标为警告);不带时行为不变。
// 导航条目因目标不在该频道而被滤除的警告是分频道发布的正常情形,在 --strict 下仍只是警告。
import { afterAll, describe, expect, it } from 'vitest';
import { type CliResult, VALID_REPO, cleanup, runCli, variant } from './repo-fixture.ts';
import type { Issue } from '../validate/issues.ts';

afterAll(cleanup);

const STALE_FILE = 'content/events/spring-update/fr.mdx';

interface JsonReport {
  ok: boolean;
  errors: number;
  warnings: number;
  issues: Issue[];
}

const parse = (result: CliResult): JsonReport => JSON.parse(result.stdout) as JsonReport;

// 合法仓里本来就有一份过期译文(spring-update 的 fr);去掉它就是一个没有警告的仓。
const noWarnings = variant((edit) => edit.remove(STALE_FILE));
// 没有过期译文,但导航指向一篇只进 preview 的文章:production 的导航滤掉它并给出警告。
const navOnly = variant((edit) => {
  edit.remove(STALE_FILE);
  edit.editJson('navigation.json', (navigation) => {
    (navigation['groups'] as { pages: string[] }[])[1]?.pages.push('blog.post:upcoming');
  });
});

describe('含一份过期译文的仓', () => {
  it('不带 --strict:退出 0,该条为警告', async () => {
    const result = await runCli('过期译文 → validate --json', ['validate', VALID_REPO, '--json']);
    expect(result.code).toBe(0);
    const report = parse(result);
    expect(report).toMatchObject({ ok: true, errors: 0, warnings: 1 });
    expect(report.issues).toEqual([expect.objectContaining({ severity: 'warning', file: STALE_FILE })]);
  });

  it('带 --strict:退出 1,清单里该条仍标为警告,ok 为 false', async () => {
    const result = await runCli('过期译文 → validate --strict --json', ['validate', VALID_REPO, '--strict', '--json']);
    expect(result.code).toBe(1);
    const report = parse(result);
    expect(report).toMatchObject({ ok: false, errors: 0, warnings: 1 });
    expect(report.issues).toEqual([
      expect.objectContaining({ severity: 'warning', file: STALE_FILE, at: 'frontmatter.sourceDigest' }),
    ]);
  });

  it('带 --strict 的文本模式:退出 1,摘要说明是过期译文导致', async () => {
    const result = await runCli('过期译文 → validate --strict', ['validate', VALID_REPO, '--strict']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`警告 ${STALE_FILE} [frontmatter.sourceDigest]`);
    expect(result.stdout).toContain('校验未通过:0 个错误,1 个警告(--strict:1 个过期译文视为失败)');
  });
});

describe('没有过期译文的仓', () => {
  it('无警告的仓带 --strict:退出 0', async () => {
    const result = await runCli('无警告 → validate --strict --json', [
      'validate',
      noWarnings.dir,
      '--strict',
      '--json',
    ]);
    expect(result.code).toBe(0);
    expect(parse(result)).toEqual({ ok: true, errors: 0, warnings: 0, issues: [] });
  });

  it('只有「导航条目被滤除」的警告:带 --strict 仍退出 0,该条仍是警告', async () => {
    const result = await runCli('导航被滤除 → validate --strict --json', [
      'validate',
      navOnly.dir,
      '--strict',
      '--json',
    ]);
    expect(result.code).toBe(0);
    const report = parse(result);
    expect(report).toMatchObject({ ok: true, errors: 0, warnings: 1 });
    expect(report.issues[0]).toMatchObject({ severity: 'warning', file: 'navigation.json' });
    expect(report.issues[0]?.message).toContain('频道 production:导航指向的页不在该频道内');
  });
});

describe('用法', () => {
  it('build 不接受 --strict:退出 2', async () => {
    const result = await runCli('build --strict', [
      'build',
      VALID_REPO,
      '--strict',
      '--channel',
      'production',
      '--commit',
      'a'.repeat(40),
      '--out',
      '/nonexistent-out-dir',
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('build 不接受 --strict');
  });

  it('发布侧命令不接受 --strict:退出 2', async () => {
    const result = await runCli('migrate --strict', ['migrate', '--database', 'x', '--strict']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('migrate 不接受 --strict');
  });
});
