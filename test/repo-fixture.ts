// 样本内容仓的测试辅助:把合法仓复制到临时目录并按场景改动,运行命令行并记录每个场景的退出码。
// 错误变体不逐个入库:它们都由合法仓(test/fixtures/repos/valid)经这里的改动函数派生。
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { main } from '../cli.ts';
import { BUNDLE_MANIFEST_FILE, type BundleManifest, type BundleReader } from '../contract/index.ts';
import type { Issue } from '../validate/issues.ts';

export const VALID_REPO = fileURLToPath(new URL('./fixtures/repos/valid', import.meta.url));
export const CLI_PATH = fileURLToPath(new URL('../cli.ts', import.meta.url));
export const COMMIT = 'a'.repeat(40);
export const OTHER_COMMIT = 'b'.repeat(40);

const created: string[] = [];

/** 新建一个临时目录(测试结束时由 cleanup 删除)。 */
export function tempDir(prefix = 'pipeline-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** 删除本文件创建的全部临时目录;各测试文件在 afterAll 里调用。 */
export function cleanup(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

type Json = Record<string, unknown>;

export class RepoEditor {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  path(relative: string): string {
    return join(this.dir, ...relative.split('/'));
  }

  read(relative: string): string {
    return readFileSync(this.path(relative), 'utf8');
  }

  write(relative: string, content: string | Uint8Array): void {
    mkdirSync(dirname(this.path(relative)), { recursive: true });
    writeFileSync(this.path(relative), content);
  }

  remove(relative: string): void {
    rmSync(this.path(relative), { recursive: true, force: true });
  }

  json(relative: string): Json {
    return JSON.parse(this.read(relative)) as Json;
  }

  writeJson(relative: string, value: unknown): void {
    this.write(relative, `${JSON.stringify(value, null, 2)}\n`);
  }

  /** 读出 JSON、原地改动、写回。 */
  editJson(relative: string, edit: (value: Json) => void): void {
    const value = this.json(relative);
    edit(value);
    this.writeJson(relative, value);
  }

  /** 按文本替换;找不到要替换的片段时报错,避免场景悄悄失效。 */
  replace(relative: string, search: string, replacement: string): void {
    const text = this.read(relative);
    if (!text.includes(search)) throw new Error(`${relative} 里没有要替换的片段:${search}`);
    this.write(relative, text.replace(search, replacement));
  }

  append(relative: string, text: string): void {
    this.write(relative, this.read(relative) + text);
  }

  symlink(target: string, relative: string): void {
    mkdirSync(dirname(this.path(relative)), { recursive: true });
    symlinkSync(target, this.path(relative));
  }
}

/** 复制合法仓到临时目录,并按场景改动。 */
export function variant(edit?: (repo: RepoEditor) => void): RepoEditor {
  const dir = join(tempDir('repo-'), 'repo');
  cpSync(VALID_REPO, dir, { recursive: true });
  const repo = new RepoEditor(dir);
  edit?.(repo);
  return repo;
}

/** 给仓加上 `docs.api`(正文由描述文件生成的类型)与一个该类型的单元。 */
export function addApiUnit(repo: RepoEditor, options: { stage: 'draft' | 'published'; withBody?: boolean }): string {
  repo.editJson('site.json', (site) => {
    (site['types'] as Json)['docs.api'] = { urlPattern: '/{locale}/docs/api/{id}' };
    site['specs'] = { 'public-api': { en: 'specs/public-api.en.json' } };
  });
  const dir = 'content/api/list-markets';
  const workflow = [{ stage: 'draft', by: 'author', at: '2026-01-01T00:00:00Z' }];
  if (options.stage === 'published') workflow.push({ stage: 'published', by: 'editor', at: '2026-01-03T00:00:00Z' });
  repo.writeJson(`${dir}/item.json`, {
    schemaVersion: 1,
    type: 'docs.api',
    id: 'list-markets',
    slug: 'list-markets',
    stage: options.stage,
    workflow,
    data: { spec: 'public-api', operationId: 'listMarkets' },
  });
  if (options.withBody === true) {
    repo.write(
      `${dir}/en.mdx`,
      mdx('List markets', 'Generated types must not carry a body file.', '## Body\n\nText.\n'),
    );
  }
  return dir;
}

/** 拼一份正文文件:frontmatter 固定占 4 行,其后空一行,所以正文从第 6 行开始。 */
export function mdx(title: string, description: string, body: string, extra = ''): string {
  return `---\ntitle: "${title}"\ndescription: "${description}"\n${extra}---\n\n${body}`;
}

/** 正文第一行在文件里的行号(frontmatter 没有额外字段时)。 */
export const BODY_FIRST_LINE = 6;

/** 一个尚不存在的输出目录路径。 */
export function freshOut(): string {
  return join(tempDir('out-'), 'bundle');
}

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function logRun(scenario: string, args: readonly string[], code: number): void {
  // 证据:逐场景记录被测命令与它的退出码(临时目录路径不稳定,只记录参数的形状)。
  const shown = args.map((arg) => (arg.startsWith(tmpdir()) ? '<临时目录>' : arg === VALID_REPO ? '<合法仓>' : arg));
  console.log(`[场景] ${scenario} | 命令: ${shown.join(' ')} | 退出码: ${code}`);
}

/** 在本进程内运行命令行入口(与可执行文件是同一个 main 函数)。 */
export async function runCli(scenario: string, args: readonly string[]): Promise<CliResult> {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  logRun(scenario, args, code);
  return { code, stdout, stderr };
}

/** 以独立进程运行命令行(node cli.ts …),取真实的进程退出码。 */
export function spawnCli(scenario: string, args: readonly string[]): CliResult {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' });
  const code = result.status ?? -1;
  logRun(`${scenario}(独立进程)`, args, code);
  return { code, stdout: result.stdout, stderr: result.stderr };
}

export interface ValidateResult extends CliResult {
  readonly issues: Issue[];
  readonly errors: Issue[];
  readonly warnings: Issue[];
}

function withIssues(result: CliResult, issues: Issue[]): ValidateResult {
  return {
    ...result,
    issues,
    errors: issues.filter((issue) => issue.severity === 'error'),
    warnings: issues.filter((issue) => issue.severity === 'warning'),
  };
}

/** validate --json,并解析出问题清单。 */
export async function validate(scenario: string, repoDir: string): Promise<ValidateResult> {
  const result = await runCli(scenario, ['validate', repoDir, '--json']);
  const parsed = JSON.parse(result.stdout) as { issues: Issue[] };
  return withIssues(result, parsed.issues);
}

const ISSUE_LINE = /^(错误|警告) (\S*) \[([^\]]*)\] (.*)$/;

/** 文本模式输出 → 问题清单。 */
export function parseIssueLines(stdout: string): Issue[] {
  return stdout
    .split('\n')
    .map((line) => ISSUE_LINE.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({
      severity: match[1] === '错误' ? 'error' : 'warning',
      file: match[2] ?? '',
      at: match[3] ?? '',
      message: match[4] ?? '',
    }));
}

/** build;失败时解析文本输出里的问题清单。 */
export async function build(
  scenario: string,
  repoDir: string,
  options: { channel?: string; commit?: string; out?: string } = {},
): Promise<ValidateResult & { out: string }> {
  const out = options.out ?? freshOut();
  const result = await runCli(scenario, [
    'build',
    repoDir,
    '--channel',
    options.channel ?? 'production',
    '--commit',
    options.commit ?? COMMIT,
    '--out',
    out,
  ]);
  return { ...withIssues(result, parseIssueLines(result.stdout)), out };
}

/** 目录下的全部文件(相对路径,`/` 分隔,已排序)。 */
export function listFiles(dir: string, base = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const relative = base === '' ? entry.name : `${base}/${entry.name}`;
      return entry.isDirectory() ? listFiles(join(dir, entry.name), relative) : [relative];
    })
    .sort();
}

/** 用文件系统实现契约的 BundleReader;读包的其余逻辑全部来自 contract/bundle.ts。 */
export function directoryReader(dir: string): BundleReader {
  return {
    list: () => Promise.resolve(listFiles(dir)),
    read: (path) => Promise.resolve(new Uint8Array(readFileSync(join(dir, ...path.split('/'))))),
  };
}

export function readManifest(dir: string): BundleManifest {
  return JSON.parse(readFileSync(join(dir, BUNDLE_MANIFEST_FILE), 'utf8')) as BundleManifest;
}

export function readText(dir: string, path: string): string {
  return readFileSync(join(dir, ...path.split('/')), 'utf8');
}

/** 生成一张纯色 PNG(可在末尾补零到指定字节数,用于体积边界)。 */
export function png(width: number, height: number, rgb: [number, number, number] = [0, 0, 0], padTo = 0): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.byteLength);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  const image = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', new Uint8Array()),
  ]);
  return image.byteLength >= padTo ? image : Buffer.concat([image, Buffer.alloc(padTo - image.byteLength)]);
}

/** 断言用:清单里是否有一条指向给定文件(与定位)的问题。 */
export function findIssue(
  issues: readonly Issue[],
  where: { file: string; at?: string; message?: RegExp; severity?: Issue['severity'] },
): Issue | undefined {
  return issues.find(
    (issue) =>
      issue.file === where.file &&
      (where.at === undefined || issue.at === where.at) &&
      (where.message === undefined || where.message.test(issue.message)) &&
      (where.severity === undefined || issue.severity === where.severity),
  );
}
