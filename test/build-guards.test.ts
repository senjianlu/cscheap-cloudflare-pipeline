// TC-14:build 的拒绝与放行——校验有错误、generated 类型、编译后页对象的体积边界。
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SIZE_LIMITS, bundleObjectPath, parseBundleRows, verifyBundle } from '../contract/index.ts';
import {
  type RepoEditor,
  addApiUnit,
  build,
  cleanup,
  directoryReader,
  findIssue,
  mdx,
  readText,
  validate,
  variant,
} from './repo-fixture.ts';

afterAll(cleanup);

describe('build 的拒绝', () => {
  it('校验有错误的仓:退出 1 并说明原因,不写任何输出文件', async () => {
    const repo = variant((edit) =>
      edit.editJson('content/blog/hello-world/item.json', (item) => {
        (item['tags'] as string[]).push('missing-tag');
      }),
    );
    const built = await build('校验有错误 → build', repo.dir);
    expect(built.code).toBe(1);
    expect(findIssue(built.errors, { file: 'content/blog/hello-world/item.json', at: 'tags.2' })?.message).toContain(
      'missing-tag',
    );
    expect(built.stdout).toContain('构建未进行');
    expect(existsSync(built.out)).toBe(false);
  });

  it('含进入目标频道的 generated 单元:退出 1,原因为「尚不支持」,不写任何输出文件', async () => {
    const repo = variant((edit) => void addApiUnit(edit, { stage: 'published' }));
    // 该仓本身通过校验;拒绝来自 build。
    expect((await validate('generated 进入频道 → validate', repo.dir)).code).toBe(0);
    const built = await build('generated 进入频道 → build production', repo.dir);
    expect(built.code).toBe(1);
    expect(built.errors).toHaveLength(1);
    expect(built.errors[0]).toMatchObject({ file: 'content/api/list-markets/item.json', at: 'type' });
    expect(built.errors[0]?.message).toContain('尚不支持');
    expect(existsSync(built.out)).toBe(false);
  });
});

describe('build 的放行', () => {
  it('generated 单元不进入目标频道时构建成功,包里没有它', async () => {
    const repo = variant((edit) => void addApiUnit(edit, { stage: 'draft' }));
    const built = await build('generated 不进入频道 → build production', repo.dir);
    expect(built.errors).toEqual([]);
    expect(built.code).toBe(0);
    const entries = parseBundleRows('entries', readText(built.out, 'rows/entries.ndjson'));
    expect(entries.some((row) => row.type === 'docs.api')).toBe(false);
    expect(entries).toHaveLength(5);
    expect((await verifyBundle(directoryReader(built.out))).ok).toBe(true);
  });
});

describe('编译后页对象的体积边界(原始正文未超限)', () => {
  const FILE = 'content/guides/getting-started/en.mdx';
  // 段落文字在页对象里出现两次(正文与搜索用文本),未知语言的代码块只出现一次:
  // 用前者粗调、后者补奇偶,可以让规范序列化后的页对象恰为任意目标字节数。
  const write = (repo: RepoEditor, paragraph: number, code: number): void =>
    repo.write(
      FILE,
      mdx(
        'Getting started',
        'The first steps.',
        `## Big\n\n${'a'.repeat(paragraph)}\n\n\`\`\`plain\n${'b'.repeat(code)}\n\`\`\`\n`,
      ),
    );

  function objectSize(out: string): number {
    const locales = parseBundleRows('entry_locales', readText(out, 'rows/entry_locales.ndjson'));
    const row = locales.find((candidate) => candidate.type === 'wiki.guide' && candidate.id === 'getting-started');
    return statSync(join(out, ...bundleObjectPath(row?.object_sha256 ?? '').split('/'))).size;
  }

  it('页对象恰等于 256 KiB 时成功,超出 1 字节时退出 1、指出对应的正文文件且不写任何输出', async () => {
    const limit = SIZE_LIMITS.page;
    expect(limit).toBe(256 * 1024);

    // 先用很小的正文量出固定开销,再算出恰好到上限所需的字数。
    const probe = variant((edit) => write(edit, 10, 1));
    const probed = await build('量出页对象的固定开销', probe.dir);
    expect(probed.code).toBe(0);
    const delta = limit - objectSize(probed.out);
    const paragraph = 10 + Math.floor(delta / 2);
    const code = 1 + (delta % 2);

    const atLimit = variant((edit) => write(edit, paragraph, code));
    const rawSize = Buffer.byteLength(atLimit.read(FILE));
    expect(rawSize).toBeLessThan(SIZE_LIMITS.body);
    const ok = await build('页对象恰等于上限 → build', atLimit.dir);
    expect(ok.errors).toEqual([]);
    expect(ok.code).toBe(0);
    expect(objectSize(ok.out)).toBe(limit);

    const over = variant((edit) => write(edit, paragraph, code + 1));
    expect(Buffer.byteLength(over.read(FILE))).toBe(rawSize + 1);
    // 原始正文未超限,拒绝发生在编译之后;validate 在内存里构建一次,同样能发现(0.2.0 起)。
    const checked = await validate('页对象超出上限 1 字节 → validate', over.dir);
    expect(checked.code).toBe(1);
    expect(checked.errors.map((issue) => issue.file)).toEqual([FILE]);
    expect(checked.errors[0]?.message).toContain(`${limit + 1} > ${limit}`);
    const rejected = await build('页对象超出上限 1 字节 → build', over.dir);
    expect(rejected.code).toBe(1);
    expect(rejected.errors).toHaveLength(1);
    expect(rejected.errors[0]?.file).toBe(FILE);
    expect(rejected.errors[0]?.message).toContain(`${limit + 1} > ${limit}`);
    expect(existsSync(rejected.out)).toBe(false);
  });
});
