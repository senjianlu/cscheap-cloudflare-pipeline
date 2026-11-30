// TC-05:管线会读取的约定位置里,符号链接一律报错、不跟随;不读取链接目标,循环链接不导致挂起。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  RepoEditor,
  build,
  cleanup,
  findIssue,
  mdx,
  png,
  readManifest,
  tempDir,
  validate,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

const MARKER = 'OUTSIDE-MARKER';

/** 仓外的目录:里面的文件一旦被读取,就会在问题清单里留下可辨认的痕迹。 */
function outside(): RepoEditor {
  const editor = new RepoEditor(tempDir('outside-'));
  editor.write('unit/item.json', `{ not json ${MARKER}`);
  editor.write('unit/en.mdx', mdx(MARKER, 'Outside the repository.', `# ${MARKER}\n`));
  editor.write('item.json', `{ not json ${MARKER}`);
  editor.write('en.mdx', `no front matter ${MARKER}\n`);
  editor.write('picture.gif', png(1, 1));
  return editor;
}

const UNIT = 'content/blog/upcoming';

describe('符号链接', () => {
  const target = outside();
  const cases: [string, string, (repo: RepoEditor) => void][] = [
    [
      '单元目录是指向仓外的符号链接',
      'content/blog/linked',
      (repo) => repo.symlink(target.path('unit'), 'content/blog/linked'),
    ],
    [
      'item.json 是指向仓外的符号链接',
      `${UNIT}/item.json`,
      (repo) => {
        repo.remove(`${UNIT}/item.json`);
        repo.symlink(target.path('item.json'), `${UNIT}/item.json`);
      },
    ],
    [
      '正文文件是指向仓外的符号链接',
      `${UNIT}/en.mdx`,
      (repo) => {
        repo.remove(`${UNIT}/en.mdx`);
        repo.symlink(target.path('en.mdx'), `${UNIT}/en.mdx`);
      },
    ],
    [
      '资源文件是指向仓外的符号链接',
      `${UNIT}/share.png`,
      (repo) => {
        // 链接目标的扩展名不在白名单内:若跟随链接去读,报出的会是别的原因。
        repo.symlink(target.path('picture.gif'), `${UNIT}/share.png`);
        repo.editJson(`${UNIT}/item.json`, (item) => void (item['seo'] = { ogImage: './share.png' }));
      },
    ],
    ['content/ 下一个指向上级目录的循环链接', 'content/loop', (repo) => repo.symlink('..', 'content/loop')],
  ];

  it.each(cases)('%s:validate 退出 1 并指出链接位置,不读取链接目标', async (name, link, edit) => {
    const repo = variant(edit);
    const started = Date.now();
    const result = await validate(name, repo.dir);
    const elapsed = Date.now() - started;

    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: link, message: /符号链接/ }), JSON.stringify(result.errors)).toBeDefined();
    // 没有读取链接目标:目标里的内容与目标自身的毛病都不出现在输出里。
    expect(result.stdout).not.toContain(MARKER);
    expect(result.errors.every((issue) => issue.message.includes('符号链接'))).toBe(true);
    expect(result.errors.some((issue) => issue.file.startsWith(`${link}/`))).toBe(false);
    // 循环链接不导致挂起。
    expect(elapsed).toBeLessThan(10_000);
  });

  it.each(cases)('%s:build 退出 1,不写任何输出', async (name, link, edit) => {
    const result = await build(`${name}(build)`, variant(edit).dir, { channel: 'preview' });
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: link, message: /符号链接/ })).toBeDefined();
    expect(existsSync(result.out)).toBe(false);
  });

  it('仓根的输入文件是符号链接时同样报错', async () => {
    const repo = variant((edit) => {
      edit.remove('navigation.json');
      edit.symlink(join(target.dir, 'item.json'), 'navigation.json');
    });
    const result = await validate('navigation.json 是符号链接', repo.dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: 'navigation.json', message: /符号链接/ })).toBeDefined();
    expect(result.stdout).not.toContain(MARKER);
  });

  // 未被任何内容引用的位置:不读取其中的文件,但符号链接本身必须报错。
  const unreferenced: [string, string, (repo: RepoEditor) => void][] = [
    [
      'assets/ 下未被引用的文件链接',
      'assets/unused.png',
      (repo) => repo.symlink(target.path('picture.gif'), 'assets/unused.png'),
    ],
    ['assets/ 下未被引用的目录链接', 'assets/shared', (repo) => repo.symlink(target.path('unit'), 'assets/shared')],
    [
      'assets/ 子目录里未被引用的文件链接',
      'assets/icons/extra.svg',
      (repo) => repo.symlink(target.path('en.mdx'), 'assets/icons/extra.svg'),
    ],
    [
      'taxonomy/ 下约定之外的文件链接',
      'taxonomy/extra.json',
      (repo) => repo.symlink(target.path('item.json'), 'taxonomy/extra.json'),
    ],
    [
      'taxonomy/ 下的词表文件是链接',
      'taxonomy/tags.json',
      (repo) => {
        repo.remove('taxonomy/tags.json');
        repo.symlink(target.path('item.json'), 'taxonomy/tags.json');
      },
    ],
    [
      'assets/ 目录本身是链接',
      'assets',
      (repo) => {
        repo.remove('assets');
        repo.symlink(target.path('unit'), 'assets');
      },
    ],
  ];

  it.each(unreferenced)('%s:validate 与 build 都退出 1 并指出链接位置,不读取链接目标', async (name, link, edit) => {
    const repo = variant(edit);
    const checked = await validate(name, repo.dir);
    expect(checked.code).toBe(1);
    const reported = checked.errors.filter((issue) => issue.file === link);
    // 同一个链接只报一次。
    expect(reported).toHaveLength(1);
    expect(reported[0]?.message).toContain('符号链接');
    expect(checked.stdout).not.toContain(MARKER);
    expect(checked.stdout).not.toContain('不是合法的 JSON');

    const built = await build(`${name}(build)`, repo.dir);
    expect(built.code).toBe(1);
    expect(findIssue(built.errors, { file: link, message: /符号链接/ })).toBeDefined();
    expect(existsSync(built.out)).toBe(false);
  });

  it('约定位置之外的目录不扫描、不读取:其中的符号链接不影响 validate 与 build', async () => {
    // node_modules/ 里包管理器大量使用符号链接;仓根其他目录同理。链接目标里带标记,用来确认没有被读取。
    const repo = variant((edit) => {
      edit.symlink(target.path('unit'), 'node_modules/some-package');
      edit.symlink(target.path('item.json'), 'node_modules/.bin/tool');
      edit.symlink('..', 'node_modules/loop');
      edit.symlink(target.path('unit'), 'shared/linked');
      edit.symlink(target.path('en.mdx'), 'linked-at-root.mdx');
    });
    const checked = await validate('约定位置之外的符号链接 → validate', repo.dir);
    expect(checked.code).toBe(0);
    expect(checked.errors).toEqual([]);
    expect(checked.issues.some((issue) => /node_modules|shared|linked-at-root/.test(issue.file))).toBe(false);
    expect(checked.stdout.includes(MARKER)).toBe(false);

    const built = await build('约定位置之外的符号链接 → build', repo.dir);
    expect(built.code).toBe(0);
    expect(built.stdout.includes(MARKER)).toBe(false);
    // 版本包的清单与没有这些链接的合法仓完全相同:链接目标没有进包。
    const plain = await build('对照:合法仓 → build', variant().dir);
    expect(readManifest(built.out).releaseId).toBe(readManifest(plain.out).releaseId);
  });

  it('对照:assets/ 下未被引用的普通文件与目录不报错', async () => {
    const repo = variant((edit) => {
      edit.write('assets/unused.png', png(1, 1));
      edit.write('assets/more/unused.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    });
    const checked = await validate('未被引用的普通资源', repo.dir);
    expect(checked.errors).toEqual([]);
    expect(checked.code).toBe(0);
  });

  it('样本自检:链接目标存在,且不在任何样本仓里', () => {
    expect(existsSync(target.path('unit/item.json'))).toBe(true);
    expect(target.dir.includes('repo-')).toBe(false);
  });
});
