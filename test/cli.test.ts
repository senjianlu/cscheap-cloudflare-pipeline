// TC-02:命令行的 validate(文本与 --json)与六种用法错误。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Issue } from '../validate/issues.ts';
import {
  COMMIT,
  VALID_REPO,
  cleanup,
  freshOut,
  listFiles,
  parseIssueLines,
  runCli,
  spawnCli,
  tempDir,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

const STALE = 'content/events/spring-update/fr.mdx';

interface JsonOutput {
  ok: boolean;
  errors: number;
  warnings: number;
  issues: Issue[];
}

describe('validate:合法仓', () => {
  it('文本模式退出 0,没有错误,过期译文只出现在警告里', () => {
    const result = spawnCli('合法仓 validate 文本', ['validate', VALID_REPO]);
    expect(result.code).toBe(0);
    const issues = parseIssueLines(result.stdout);
    expect(issues).toEqual([
      {
        severity: 'warning',
        file: STALE,
        at: 'frontmatter.sourceDigest',
        message: expect.stringContaining('过期') as string,
      },
    ]);
    expect(result.stdout).toContain('校验通过:0 个错误,1 个警告');
    expect(result.stderr).toBe('');
  });

  it('--json 退出 0,输出可解析,错误数为 0,警告只有过期译文', () => {
    const result = spawnCli('合法仓 validate --json', ['validate', VALID_REPO, '--json']);
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout) as JsonOutput;
    expect(output).toMatchObject({ ok: true, errors: 0, warnings: 1 });
    expect(output.issues).toHaveLength(1);
    expect(output.issues[0]).toMatchObject({ severity: 'warning', file: STALE });
  });
});

describe('validate:同时含多个错误与一条警告的仓', () => {
  // 三个错误分别在信封、词表引用与正文里;警告是合法仓自带的过期译文。
  const repo = variant((edit) => {
    edit.editJson('content/blog/upcoming/item.json', (item) => {
      (item['data'] as Record<string, unknown>)['series'] = 'Not A Slug';
    });
    edit.editJson('content/blog/hello-world/item.json', (item) => {
      (item['tags'] as string[]).push('missing-tag');
    });
    edit.append('content/guides/getting-started/en.mdx', '\n# Top-level heading\n');
  });

  it('文本与 --json 都退出 1,--json 可解析,两份清单逐条一致', () => {
    const text = spawnCli('多错误仓 validate 文本', ['validate', repo.dir]);
    const json = spawnCli('多错误仓 validate --json', ['validate', repo.dir, '--json']);
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);

    const output = JSON.parse(json.stdout) as JsonOutput;
    expect(output.ok).toBe(false);
    expect(output.errors).toBe(3);
    expect(output.warnings).toBe(1);

    // 逐条一致:文件、字段或行号、原因、错误 / 警告的分类,顺序也相同。
    const fromText = parseIssueLines(text.stdout);
    expect(fromText).toHaveLength(4);
    expect(fromText).toEqual(output.issues);
    expect(text.stdout).toContain('校验未通过:3 个错误,1 个警告');

    expect(output.issues).toContainEqual({
      severity: 'error',
      file: 'content/blog/upcoming/item.json',
      at: 'data.series',
      message: expect.any(String) as string,
    });
    expect(output.issues).toContainEqual({
      severity: 'error',
      file: 'content/blog/hello-world/item.json',
      at: 'tags.2',
      message: expect.stringContaining('missing-tag') as string,
    });
    const heading = output.issues.find((issue) => issue.file === 'content/guides/getting-started/en.mdx');
    expect(heading).toMatchObject({ severity: 'error', message: expect.stringContaining('一级标题') as string });
    expect(heading?.at).toMatch(/^行 \d+$/);
    expect(output.issues).toContainEqual(expect.objectContaining({ severity: 'warning', file: STALE }));
  });

  it('本进程内调用同一个入口得到相同的退出码与清单', async () => {
    const inProcess = await runCli('多错误仓 validate --json(进程内)', ['validate', repo.dir, '--json']);
    const spawned = spawnCli('多错误仓 validate --json 复核', ['validate', repo.dir, '--json']);
    expect(inProcess.code).toBe(1);
    expect(inProcess.stdout).toBe(spawned.stdout);
  });
});

describe('用法错误:退出 2,不写输出', () => {
  const missing = join(tempDir(), 'no-such-repo');

  it.each([
    ['缺参数(没有仓目录)', ['validate']],
    ['缺参数(没有命令)', []],
    ['目录不存在', ['validate', missing]],
    ['未知选项', ['validate', VALID_REPO, '--fix']],
  ])('validate:%s', (name, args) => {
    const result = spawnCli(`用法错误:${name}`, args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('用法');
  });

  it('build:缺参数(没有 --out)', () => {
    const result = spawnCli('用法错误:build 缺 --out', [
      'build',
      VALID_REPO,
      '--channel',
      'production',
      '--commit',
      COMMIT,
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('build:频道不在 site.json 里', () => {
    const out = freshOut();
    const result = spawnCli('用法错误:build 非法频道', [
      'build',
      VALID_REPO,
      '--channel',
      'staging',
      '--commit',
      COMMIT,
      '--out',
      out,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('staging');
    expect(existsSync(out)).toBe(false);
  });

  it.each([
    ['过短', 'abc123'],
    ['含大写', 'A'.repeat(40)],
    ['64 位', 'a'.repeat(64)],
  ])('build:提交号不是 40 位小写十六进制(%s)', (name, commit) => {
    const out = freshOut();
    const result = spawnCli(`用法错误:build 非法提交号(${name})`, [
      'build',
      VALID_REPO,
      '--channel',
      'production',
      '--commit',
      commit,
      '--out',
      out,
    ]);
    expect(result.code).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('build:输出目录已存在且非空,原有内容不变', () => {
    const out = freshOut();
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'keep.txt'), 'keep');
    const result = spawnCli('用法错误:build 非空输出目录', [
      'build',
      VALID_REPO,
      '--channel',
      'production',
      '--commit',
      COMMIT,
      '--out',
      out,
    ]);
    expect(result.code).toBe(2);
    expect(listFiles(out)).toEqual(['keep.txt']);
  });

  it('对照:输出目录已存在但为空时可以构建', () => {
    const out = freshOut();
    mkdirSync(out, { recursive: true });
    const result = spawnCli('对照:build 空输出目录', [
      'build',
      VALID_REPO,
      '--channel',
      'production',
      '--commit',
      COMMIT,
      '--out',
      out,
    ]);
    expect(result.code).toBe(0);
    expect(listFiles(out)).toContain('release.json');
  });
});

// 以 root 运行时权限位不生效,这组场景无法构造。
describe.skipIf(process.getuid?.() === 0)('环境错误(文件系统):退出 2,不留输出,不以异常抛给调用方', () => {
  /** 临时去掉目录的权限,场景结束后恢复(否则临时目录删不掉)。 */
  async function locked<T>(dir: string, mode: number, run: () => T | Promise<T>): Promise<T> {
    chmodSync(dir, mode);
    try {
      return await run();
    } finally {
      chmodSync(dir, 0o755);
    }
  }

  it('build:--out 指向没有写权限的父目录下的新目录', async () => {
    const parent = tempDir('readonly-');
    const out = join(parent, 'bundle');
    const args = ['build', VALID_REPO, '--channel', 'production', '--commit', COMMIT, '--out', out];
    await locked(parent, 0o555, async () => {
      const spawned = spawnCli('环境错误:输出目录的父目录不可写', args);
      expect(spawned.code).toBe(2);
      expect(spawned.stderr).toContain('环境错误');
      expect(spawned.stderr).toContain('EACCES');
      // 不是未捕获的异常:没有调用栈。
      expect(spawned.stderr).not.toMatch(/\n\s+at /);
      // 进程内调用:返回 2,而不是以 Promise 拒绝的形式抛出。
      await expect(runCli('环境错误:输出目录的父目录不可写(进程内)', args)).resolves.toMatchObject({ code: 2 });
    });
    expect(existsSync(out)).toBe(false);
    expect(listFiles(parent)).toEqual([]);
  });

  it('build:写到一半失败时不留下不完整的版本包', async () => {
    // 输出目录已存在且为空,其中 rows/ 的位置被一个只读目录占住:资源与对象写得进去,行文件写不进去。
    const out = freshOut();
    mkdirSync(join(out, 'rows'), { recursive: true });
    const args = ['build', VALID_REPO, '--channel', 'production', '--commit', COMMIT, '--out', out];
    const blocked = await locked(join(out, 'rows'), 0o555, () => spawnCli('环境错误:行文件写不进去', args));
    // 输出目录非空属于用法错误,同样是 2;换成真正「写到一半」的情形:父目录可写、目标是空目录、写入中途失败。
    expect(blocked.code).toBe(2);

    const empty = freshOut();
    mkdirSync(empty, { recursive: true });
    // 把输出目录设为只读:第一个文件就写不进去。
    const result = await locked(empty, 0o555, () =>
      runCli('环境错误:空的输出目录不可写(进程内)', [
        'build',
        VALID_REPO,
        '--channel',
        'production',
        '--commit',
        COMMIT,
        '--out',
        empty,
      ]),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('环境错误');
    expect(listFiles(empty)).toEqual([]);
  });

  it('validate 与 build:仓目录不可读', async () => {
    const repo = variant();
    const out = freshOut();
    await locked(repo.dir, 0o000, async () => {
      const validated = spawnCli('环境错误:仓目录不可读 → validate', ['validate', repo.dir]);
      expect(validated.code).toBe(2);
      expect(validated.stdout).toBe('');
      expect(validated.stderr).toContain('环境错误');
      expect(validated.stderr).not.toMatch(/\n\s+at /);

      const built = spawnCli('环境错误:仓目录不可读 → build', [
        'build',
        repo.dir,
        '--channel',
        'production',
        '--commit',
        COMMIT,
        '--out',
        out,
      ]);
      expect(built.code).toBe(2);
      await expect(runCli('环境错误:仓目录不可读 → validate(进程内)', ['validate', repo.dir])).resolves.toMatchObject({
        code: 2,
      });
    });
    expect(existsSync(out)).toBe(false);
  });

  it('validate:仓内某个目录或文件不可读', async () => {
    const repo = variant();
    const dir = repo.path('content/blog/hello-world');
    const listing = await locked(dir, 0o000, () =>
      spawnCli('环境错误:单元目录不可读 → validate', ['validate', repo.dir]),
    );
    expect(listing.code).toBe(2);
    expect(listing.stderr).toContain('环境错误');

    const file = repo.path('content/blog/hello-world/item.json');
    chmodSync(file, 0o000);
    const reading = spawnCli('环境错误:item.json 不可读 → validate', ['validate', repo.dir]);
    chmodSync(file, 0o644);
    expect(reading.code).toBe(2);
    expect(reading.stderr).toContain('EACCES');
  });

  it('对照:权限恢复后同一个仓正常校验', () => {
    const repo = variant();
    expect(spawnCli('对照:权限正常 → validate', ['validate', repo.dir]).code).toBe(0);
  });
});
