// TC-13:确定性——同一样本仓、同一参数的输出逐字节相同,且不依赖文件系统的遍历顺序。
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { VALID_REPO, build, cleanup, listFiles, tempDir } from './repo-fixture.ts';

afterAll(cleanup);

/** 目录的完整内容:路径 → 字节(十六进制),用于逐字节比较。 */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    listFiles(dir).map((path) => [path, readFileSync(join(dir, ...path.split('/'))).toString('hex')]),
  );
}

/** 把样本仓复制一份,文件按与原顺序不同的次序创建(先按路径倒序,再把奇偶位置对调)。 */
function shuffledCopy(): string {
  const dir = join(tempDir('shuffled-'), 'repo');
  const files = listFiles(VALID_REPO).reverse();
  const order = [...files.filter((_, index) => index % 2 === 1), ...files.filter((_, index) => index % 2 === 0)];
  expect(order).not.toEqual(listFiles(VALID_REPO));
  for (const path of order) {
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(VALID_REPO, ...path.split('/')), target);
  }
  expect(listFiles(dir)).toEqual(listFiles(VALID_REPO));
  return dir;
}

describe('确定性', () => {
  it('两次构建与打乱创建顺序后的第三次构建:三个输出目录逐字节相同', async () => {
    const first = await build('第一次 build', VALID_REPO);
    const second = await build('第二次 build(同一参数)', VALID_REPO);
    const third = await build('打乱文件创建顺序的副本 → build', shuffledCopy());
    expect([first.code, second.code, third.code]).toEqual([0, 0, 0]);

    const expected = snapshot(first.out);
    expect(Object.keys(expected).length).toBeGreaterThan(20);
    expect(snapshot(second.out)).toEqual(expected);
    expect(snapshot(third.out)).toEqual(expected);
  });

  it('输出里没有时间戳,也没有本机路径', async () => {
    const built = await build('检查输出内容', VALID_REPO);
    const text = listFiles(built.out)
      .filter((path) => !path.startsWith('assets/'))
      .map((path) => readFileSync(join(built.out, ...path.split('/')), 'utf8'))
      .join('\n');
    // 用布尔断言,失败时不把整个包的内容打印出来。
    expect(text.includes(VALID_REPO)).toBe(false);
    expect(/created_?at|activated_?at|assets_verified/i.test(text)).toBe(false);
  });
});
