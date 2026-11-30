#!/usr/bin/env node
// 命令行入口:validate(只校验)与 build(校验通过后按频道编译并写出版本包)。
// 退出码:0 = 成功;1 = 有校验或编译错误;2 = 用法或环境错误(缺参数、目录不存在、未知选项等)。
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildBundle } from './bundle/build.ts';
import { projectChannel } from './bundle/project.ts';
import { writeBundle } from './bundle/write.ts';
import { checkChannel } from './validate/channel.ts';
import { checkRepo } from './validate/cross.ts';
import { type Issue, countIssues, formatIssue, sortIssues } from './validate/issues.ts';
import { loadRepo } from './validate/repo.ts';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const USAGE = `用法:
  validate <仓目录> [--json]
      按契约校验内容仓,并对 site.json 配置的每个频道做检查。
  build <仓目录> --channel <频道> --commit <提交号> --out <目录>
      校验通过后按指定频道编译,把版本包写到 <目录>(必须不存在或为空)。

退出码:0 = 成功;1 = 有校验或编译错误;2 = 用法或环境错误。`;

const EXIT_OK = 0;
const EXIT_INVALID = 1;
const EXIT_USAGE = 2;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

class UsageError extends Error {}

/** 文件系统的环境错误(权限不足、路径不存在或类型不符、磁盘写不进等):Node 的系统错误都带 code 与 syscall。 */
function environmentFailure(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  if (typeof code !== 'string' || typeof syscall !== 'string') return undefined;
  return `环境错误:文件系统操作失败(${code},${syscall}${typeof path === 'string' ? `,${path}` : ''})`;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function report(issues: readonly Issue[], io: CliIo): void {
  for (const issue of issues) io.stdout(`${formatIssue(issue)}\n`);
}

function summary(issues: readonly Issue[]): string {
  const { errors, warnings } = countIssues(issues);
  return `${errors} 个错误,${warnings} 个警告`;
}

function validate(repoDir: string, json: boolean, io: CliIo): number {
  const loaded = loadRepo(repoDir);
  const collected = [...loaded.issues];
  if (loaded.ok) {
    collected.push(...checkRepo(loaded.repo));
    for (const channel of Object.keys(loaded.repo.contract.site.channels).sort()) {
      collected.push(...checkChannel(loaded.repo, projectChannel(loaded.repo, channel)));
    }
  }
  const issues = sortIssues(collected);
  const { errors, warnings } = countIssues(issues);
  if (json) {
    io.stdout(`${JSON.stringify({ ok: errors === 0, errors, warnings, issues }, null, 2)}\n`);
  } else {
    report(issues, io);
    io.stdout(`${errors === 0 ? '校验通过' : '校验未通过'}:${summary(issues)}\n`);
  }
  return errors === 0 ? EXIT_OK : EXIT_INVALID;
}

async function build(
  repoDir: string,
  options: { channel: string; commit: string; out: string },
  io: CliIo,
): Promise<number> {
  if (!COMMIT_PATTERN.test(options.commit)) throw new UsageError('--commit 必须是 40 位小写十六进制的提交号');
  const outDir = resolve(options.out);
  if (existsSync(outDir) && (!isDirectory(outDir) || readdirSync(outDir).length > 0)) {
    throw new UsageError(`输出目录已存在且非空:${options.out}`);
  }

  const loaded = loadRepo(repoDir);
  if (!loaded.ok) {
    const issues = sortIssues(loaded.issues);
    report(issues, io);
    io.stdout(`构建未进行:${summary(issues)}\n`);
    return EXIT_INVALID;
  }
  const { repo } = loaded;
  if (!Object.hasOwn(repo.contract.site.channels, options.channel)) {
    throw new UsageError(`频道不在 site.json 的 channels 内:${options.channel}`);
  }

  // 公共检查 + 目标频道的检查;其他频道的问题不影响本次构建。
  const projection = projectChannel(repo, options.channel);
  const checked = sortIssues([...loaded.issues, ...checkRepo(repo), ...checkChannel(repo, projection)]);
  report(checked, io);
  if (countIssues(checked).errors > 0) {
    io.stdout(`构建未进行:${summary(checked)}\n`);
    return EXIT_INVALID;
  }

  const built = await buildBundle(repo, projection, { commit: options.commit });
  if (!built.ok) {
    const issues = sortIssues(built.issues);
    report(issues, io);
    io.stdout(`构建失败:${summary(issues)}\n`);
    return EXIT_INVALID;
  }
  const existed = existsSync(outDir);
  try {
    writeBundle(outDir, built.bundle);
  } catch (error) {
    // 写到一半失败时不留下不完整的版本包:清掉本次写入的内容(输出目录原本不存在则连目录一起删)。
    try {
      if (existed)
        for (const name of readdirSync(outDir)) rmSync(`${outDir}/${name}`, { recursive: true, force: true });
      else rmSync(outDir, { recursive: true, force: true });
    } catch {
      // 清理失败不掩盖原来的错误。
    }
    throw error;
  }
  const { manifest } = built.bundle;
  io.stdout(
    `已构建版本 ${manifest.releaseId}(频道 ${manifest.channel}):${manifest.expected.entries} 个条目,` +
      `${manifest.expected.objects} 个正文对象,${manifest.expected.release_assets} 个资源\n`,
  );
  return EXIT_OK;
}

const defaultIo: CliIo = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

/** 运行命令行;返回退出码。`argv` 不含 node 与脚本路径。 */
export async function main(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        allowPositionals: true,
        strict: true,
        options: {
          json: { type: 'boolean' },
          channel: { type: 'string' },
          commit: { type: 'string' },
          out: { type: 'string' },
        },
      });
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : '参数不合法');
    }
    const [command, repoArg, ...extra] = parsed.positionals;
    const { json, channel, commit, out } = parsed.values;
    if (command !== 'validate' && command !== 'build') throw new UsageError('缺少命令:validate 或 build');
    if (repoArg === undefined) throw new UsageError('缺少参数:<仓目录>');
    if (extra.length > 0) throw new UsageError(`多余的参数:${extra.join(' ')}`);
    const repoDir = resolve(repoArg);
    if (!isDirectory(repoDir)) throw new UsageError(`仓目录不存在:${repoArg}`);

    if (command === 'validate') {
      if (channel !== undefined || commit !== undefined || out !== undefined) {
        throw new UsageError('validate 不接受 --channel、--commit、--out');
      }
      return validate(repoDir, json === true, io);
    }
    if (json === true) throw new UsageError('build 不接受 --json');
    if (channel === undefined) throw new UsageError('缺少选项:--channel');
    if (commit === undefined) throw new UsageError('缺少选项:--commit');
    if (out === undefined) throw new UsageError('缺少选项:--out');
    return await build(repoDir, { channel, commit, out }, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n\n${USAGE}\n`);
      return EXIT_USAGE;
    }
    // 读、列目录、写包时的文件系统错误属于环境错误:说明原因并返回 2,不以异常的形式抛给调用方。
    const failure = environmentFailure(error);
    if (failure === undefined) throw error;
    io.stderr(`${failure}\n`);
    return EXIT_USAGE;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
