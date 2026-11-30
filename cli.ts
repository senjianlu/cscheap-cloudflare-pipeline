#!/usr/bin/env node
// 命令行入口:validate(只校验)、build(校验通过后按频道编译并写出版本包),以及发布侧的
// migrate(应用 D1 迁移)、publish(把版本包写入 D1 / R2 并切换指针)、rollback(把指针指回某个版本)。
// 退出码:0 = 成功;1 = 有校验或编译错误,或发布被拒、失败(含冲突);
// 2 = 用法或环境错误(缺参数、目录不存在、未知选项、缺环境变量等)。
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildBundle, checkBuild } from './bundle/build.ts';
import { projectChannel } from './bundle/project.ts';
import { writeBundle } from './bundle/write.ts';
import { loadCredentials } from './config.ts';
import { type Credentials, type Runtime, resolveDatabase } from './publish/client.ts';
import { PublishFailure, inStep } from './publish/failure.ts';
import { migrate } from './publish/migrate.ts';
import { publishBundle } from './publish/publish.ts';
import { rollback } from './publish/rollback.ts';
import { checkChannel } from './validate/channel.ts';
import { checkRepo } from './validate/cross.ts';
import { type Issue, countIssues, formatIssue, sortIssues } from './validate/issues.ts';
import { STALE_TRANSLATION_MESSAGE, loadRepo } from './validate/repo.ts';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** 发布侧命令的运行环境:环境变量、出站请求、时钟与等待都可注入(测试不访问真网)。 */
export interface CliRuntime extends Runtime {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 迁移目录;缺省为随包分发的 migrations/。 */
  readonly migrationsDir?: string;
}

const USAGE = `用法:
  validate <仓目录> [--json] [--strict]
      按契约校验内容仓,并对 site.json 配置的每个频道做检查(含在内存里完整构建一次才能发现的问题,不写盘)。
      --strict:有过期译文时也以 1 退出(该条仍标为警告)。
  build <仓目录> --channel <频道> --commit <提交号> --out <目录>
      校验通过后按指定频道编译,把版本包写到 <目录>(必须不存在或为空)。
  migrate --database <D1 库标识或库名>
      把尚未应用的迁移按文件名顺序应用到目标库;重复运行无副作用。
  publish <版本包目录> --database <D1 库标识或库名> --bucket <R2 桶名> [--no-activate]
      把版本包写入 D1 / R2,核对后置为就绪并切换频道指针;--no-activate 只写到就绪。
      中断或失败后原样重跑同一条命令即可继续。
  rollback --database <D1 库标识或库名> --source <来源> --channel <频道> [--to <releaseId>]
      把指针指向目标版本;不给 --to 时取指针的上一个版本。只改指针,不删数据。

migrate、publish、rollback 从环境变量 CLOUDFLARE_ACCOUNT_ID 与 CLOUDFLARE_API_TOKEN 读取账户标识与令牌。
--database 的值形如 UUID 时按库标识使用;否则按库名经接口查出唯一的同名库,找不到或有重名时以 2 退出。

退出码:0 = 成功;1 = 有校验或编译错误,或发布被拒、失败(含冲突);2 = 用法或环境错误。`;

const EXIT_OK = 0;
const EXIT_INVALID = 1;
const EXIT_USAGE = 2;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const RELEASE_ID_PATTERN = /^[0-9a-f]{64}$/;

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

function isStaleTranslation(issue: Issue): boolean {
  return issue.severity === 'warning' && issue.message === STALE_TRANSLATION_MESSAGE;
}

async function validate(repoDir: string, options: { json: boolean; strict: boolean }, io: CliIo): Promise<number> {
  const loaded = loadRepo(repoDir);
  const collected = [...loaded.issues];
  if (loaded.ok) {
    const { repo } = loaded;
    const common = [...loaded.issues, ...checkRepo(repo)];
    collected.push(...common.slice(loaded.issues.length));
    // 构建期才能发现的问题:与 build 的门槛相同,公共检查与该频道的检查都没有错误时才在内存里构建一次。
    // 各频道构建出的同一条问题只报一次。
    const built = new Map<string, Issue>();
    for (const channel of Object.keys(repo.contract.site.channels).sort()) {
      const projection = projectChannel(repo, channel);
      const checked = checkChannel(repo, projection);
      collected.push(...checked);
      if (countIssues([...common, ...checked]).errors > 0) continue;
      for (const issue of await checkBuild(repo, projection)) {
        built.set(JSON.stringify([issue.severity, issue.file, issue.at, issue.message]), issue);
      }
    }
    collected.push(...built.values());
  }
  const issues = sortIssues(collected);
  const { errors, warnings } = countIssues(issues);
  // --strict 只把过期译文这一种警告当作失败;其余警告(如导航条目因目标不在该频道而被滤除)仍只是警告。
  const stale = options.strict ? issues.filter(isStaleTranslation).length : 0;
  const ok = errors === 0 && stale === 0;
  if (options.json) {
    io.stdout(`${JSON.stringify({ ok, errors, warnings, issues }, null, 2)}\n`);
  } else {
    report(issues, io);
    const strictNote = stale > 0 ? `(--strict:${stale} 个过期译文视为失败)` : '';
    io.stdout(`${ok ? '校验通过' : '校验未通过'}:${summary(issues)}${strictNote}\n`);
  }
  return ok ? EXIT_OK : EXIT_INVALID;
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

const defaultRuntime: CliRuntime = {
  env: process.env,
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

function requireCredentials(runtime: CliRuntime): Credentials {
  const loaded = loadCredentials(runtime.env);
  if (!loaded.ok) throw new UsageError(`缺少环境变量:${loaded.missing.join('、')}`);
  return loaded.credentials;
}

function requireOption(value: string | undefined, name: string): string {
  if (value === undefined || value === '') throw new UsageError(`缺少选项:--${name}`);
  return value;
}

type Values = Record<string, string | boolean | undefined>;

function rejectOptions(command: string, values: Values, names: readonly string[]): void {
  const given = names.filter((name) => values[name] !== undefined);
  if (given.length > 0) throw new UsageError(`${command} 不接受 ${given.map((name) => `--${name}`).join('、')}`);
}

const PUBLISH_COMMANDS = ['migrate', 'publish', 'rollback'] as const;
type PublishCommand = (typeof PUBLISH_COMMANDS)[number];

/** 发布侧的三个命令。失败(PublishFailure)时输出原因码与停在哪一步,返回 1。 */
async function runPublishCommand(
  command: PublishCommand,
  positionals: readonly string[],
  values: Values,
  io: CliIo,
  runtime: CliRuntime,
): Promise<number> {
  const text = (name: string): string | undefined => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };
  rejectOptions(command, values, ['json', 'strict', 'commit', 'out']);
  const log = (line: string): void => io.stdout(`${line}\n`);
  const started = runtime.now().getTime();
  // --database 可以是库标识或库名;库名经接口解析,解析出的标识不进日志。
  const database = async (credentials: Credentials): Promise<string> => {
    const given = requireOption(text('database'), 'database');
    const step = '解析库名';
    const begun = runtime.now().getTime();
    const resolved = await inStep(step, () => resolveDatabase(runtime, credentials, given));
    if (resolved.kind === 'not-found') {
      throw new UsageError('按库名找不到 D1 库:--database 的值既不是库标识,也没有同名的库');
    }
    if (resolved.kind === 'ambiguous') {
      throw new UsageError(`有 ${resolved.count} 个同名的 D1 库,请改用库标识`);
    }
    if (resolved.kind === 'name') log(`[${step}] 已找到同名的库,耗时 ${runtime.now().getTime() - begun} ms`);
    return resolved.id;
  };
  try {
    if (command === 'migrate') {
      rejectOptions(command, values, ['bucket', 'no-activate', 'source', 'channel', 'to']);
      if (positionals.length > 0) throw new UsageError(`多余的参数:${positionals.join(' ')}`);
      requireOption(text('database'), 'database');
      const credentials = requireCredentials(runtime);
      await migrate(
        {
          database: await database(credentials),
          ...(runtime.migrationsDir === undefined ? {} : { migrationsDir: runtime.migrationsDir }),
        },
        { runtime, credentials, log },
      );
    } else if (command === 'publish') {
      rejectOptions(command, values, ['source', 'channel', 'to']);
      const [bundleArg, ...extra] = positionals;
      if (bundleArg === undefined) throw new UsageError('缺少参数:<版本包目录>');
      if (extra.length > 0) throw new UsageError(`多余的参数:${extra.join(' ')}`);
      const bundleDir = resolve(bundleArg);
      if (!isDirectory(bundleDir)) throw new UsageError(`版本包目录不存在:${bundleArg}`);
      requireOption(text('database'), 'database');
      const bucket = requireOption(text('bucket'), 'bucket');
      const credentials = requireCredentials(runtime);
      const result = await publishBundle(
        { bundleDir, database: await database(credentials), bucket, activate: values['no-activate'] !== true },
        { runtime, credentials, log },
      );
      io.stdout(
        `发布完成:版本 ${result.releaseId}${result.activation === 'skipped' ? '(已就绪,未激活)' : ''},` +
          `耗时 ${runtime.now().getTime() - started} ms\n`,
      );
    } else {
      rejectOptions(command, values, ['bucket', 'no-activate']);
      if (positionals.length > 0) throw new UsageError(`多余的参数:${positionals.join(' ')}`);
      requireOption(text('database'), 'database');
      const source = requireOption(text('source'), 'source');
      const channel = requireOption(text('channel'), 'channel');
      const to = text('to');
      if (to !== undefined && !RELEASE_ID_PATTERN.test(to)) {
        throw new UsageError('--to 必须是 64 位小写十六进制的 releaseId');
      }
      const credentials = requireCredentials(runtime);
      await rollback(
        { database: await database(credentials), source, channel, ...(to === undefined ? {} : { to }) },
        { runtime, credentials, log },
      );
    }
    return EXIT_OK;
  } catch (error) {
    if (!(error instanceof PublishFailure)) throw error;
    io.stderr(`失败:原因码 ${error.reason},停在步骤「${error.step}」:${error.message}\n`);
    return EXIT_INVALID;
  }
}

/** 运行命令行;返回退出码。`argv` 不含 node 与脚本路径。 */
export async function main(
  argv: readonly string[],
  io: CliIo = defaultIo,
  runtime: CliRuntime = defaultRuntime,
): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        allowPositionals: true,
        strict: true,
        options: {
          json: { type: 'boolean' },
          strict: { type: 'boolean' },
          channel: { type: 'string' },
          commit: { type: 'string' },
          out: { type: 'string' },
          database: { type: 'string' },
          bucket: { type: 'string' },
          'no-activate': { type: 'boolean' },
          source: { type: 'string' },
          to: { type: 'string' },
        },
      });
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : '参数不合法');
    }
    const [command, ...rest] = parsed.positionals;
    if ((PUBLISH_COMMANDS as readonly string[]).includes(command ?? '')) {
      return await runPublishCommand(command as PublishCommand, rest, parsed.values, io, runtime);
    }
    const [repoArg, ...extra] = rest;
    const { json, strict, channel, commit, out } = parsed.values;
    if (command !== 'validate' && command !== 'build') {
      throw new UsageError('缺少命令:validate、build、migrate、publish 或 rollback');
    }
    rejectOptions(command, parsed.values, ['database', 'bucket', 'no-activate', 'source', 'to']);
    if (repoArg === undefined) throw new UsageError('缺少参数:<仓目录>');
    if (extra.length > 0) throw new UsageError(`多余的参数:${extra.join(' ')}`);
    const repoDir = resolve(repoArg);
    if (!isDirectory(repoDir)) throw new UsageError(`仓目录不存在:${repoArg}`);

    if (command === 'validate') {
      if (channel !== undefined || commit !== undefined || out !== undefined) {
        throw new UsageError('validate 不接受 --channel、--commit、--out');
      }
      return await validate(repoDir, { json: json === true, strict: strict === true }, io);
    }
    if (json === true) throw new UsageError('build 不接受 --json');
    if (strict === true) throw new UsageError('build 不接受 --strict');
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
