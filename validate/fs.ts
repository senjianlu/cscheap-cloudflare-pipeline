// 内容仓的读取边界:任何位置的符号链接一律报错、不跟随;读文件之前先按体积上限检查。
// 路径一律是相对仓根、用 `/` 分隔的写法;调用方不得传入含 `.` 或 `..` 段的路径。
import { type Dirent, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type SizeKind, checkSize } from '../contract/index.ts';

export type Inspection =
  | { readonly kind: 'file'; readonly size: number }
  | { readonly kind: 'directory' }
  | { readonly kind: 'missing' }
  /** `at` 是符号链接自身的相对路径(可能是所查路径的某一级上级目录)。 */
  | { readonly kind: 'symlink'; readonly at: string }
  | { readonly kind: 'other' };

export function absolutePath(root: string, relative: string): string {
  return relative === '' ? root : join(root, ...relative.split('/'));
}

/** 逐级查看路径上的每一段(不跟随链接),返回末段的类别。 */
export function inspect(root: string, relative: string): Inspection {
  const segments = relative.split('/');
  let last: Inspection = { kind: 'directory' };
  for (let index = 0; index < segments.length; index += 1) {
    const current = segments.slice(0, index + 1).join('/');
    let stat;
    try {
      stat = lstatSync(absolutePath(root, current));
    } catch (error) {
      // 只有「不存在」算作缺失;权限不足等环境错误原样抛出,由命令行按环境错误处理。
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      throw error;
    }
    if (stat.isSymbolicLink()) return { kind: 'symlink', at: current };
    if (stat.isDirectory()) last = { kind: 'directory' };
    else if (stat.isFile()) last = { kind: 'file', size: stat.size };
    else last = { kind: 'other' };
    if (last.kind !== 'directory' && index < segments.length - 1) return { kind: 'missing' };
  }
  return last;
}

export type ReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: 'missing' | 'not-file' }
  | { readonly ok: false; readonly reason: 'symlink'; readonly at: string }
  | { readonly ok: false; readonly reason: 'too-large'; readonly size: number; readonly limit: number };

/** 读一个文件:先确认路径上没有符号链接,再按 `kind` 检查体积,通过后才读入内容。 */
export function readChecked(root: string, relative: string, kind: SizeKind): ReadResult {
  const found = inspect(root, relative);
  if (found.kind === 'missing') return { ok: false, reason: 'missing' };
  if (found.kind === 'symlink') return { ok: false, reason: 'symlink', at: found.at };
  if (found.kind !== 'file') return { ok: false, reason: 'not-file' };
  const size = checkSize(kind, found.size);
  if (!size.ok) return { ok: false, reason: 'too-large', size: size.size, limit: size.limit };
  const bytes = new Uint8Array(readFileSync(absolutePath(root, relative)));
  // 文件可能在查看之后被改动,读到的内容再查一次。
  const actual = checkSize(kind, bytes);
  if (!actual.ok) return { ok: false, reason: 'too-large', size: actual.size, limit: actual.limit };
  return { ok: true, bytes };
}

/** 读取失败的原因 → 面向人的说明。 */
export function describeReadFailure(result: Exclude<ReadResult, { ok: true }>): string {
  switch (result.reason) {
    case 'missing':
      return '文件不存在';
    case 'not-file':
      return '不是普通文件';
    case 'symlink':
      return `路径上有符号链接(${result.at}),不读取链接目标`;
    case 'too-large':
      return `超过体积上限(${result.size} > ${result.limit} 字节)`;
  }
}

export interface DirEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory' | 'symlink' | 'other';
}

function kindOf(entry: Dirent): DirEntry['kind'] {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  return 'other';
}

/** 列目录(不跟随链接),按名称的码位顺序排序,所以结果与文件系统的遍历顺序无关。 */
export function listDirectory(root: string, relative: string): DirEntry[] {
  return readdirSync(absolutePath(root, relative), { withFileTypes: true })
    .map((entry) => ({ name: entry.name, kind: kindOf(entry) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** 按 UTF-8 解码;不是合法的 UTF-8 时返回 undefined。 */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}
