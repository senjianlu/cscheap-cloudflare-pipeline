// 使用方配置 site.json 的读取:先查体积,再解析,最后交给契约生成带上下文的 schema。
import { type Contract, ContractError, createContract } from './contract/index.ts';
import { decodeUtf8, describeReadFailure, readChecked } from './validate/fs.ts';
import { type Issue, fieldPath } from './validate/issues.ts';

export const SITE_FILE = 'site.json';

export type SiteLoad =
  { readonly ok: true; readonly contract: Contract } | { readonly ok: false; readonly issues: Issue[] };

function fail(at: string, message: string): SiteLoad {
  return { ok: false, issues: [{ severity: 'error', file: SITE_FILE, at, message }] };
}

/** 读取并校验内容仓根的 site.json。 */
export function loadSite(root: string): SiteLoad {
  const read = readChecked(root, SITE_FILE, 'site');
  if (!read.ok) return fail('', describeReadFailure(read));
  const text = decodeUtf8(read.bytes);
  if (text === undefined) return fail('', '不是合法的 UTF-8 文本');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail('', '不是合法的 JSON');
  }
  try {
    return { ok: true, contract: createContract(value) };
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    const issues = (error as ContractError & { issues?: { path: PropertyKey[]; message: string }[] }).issues ?? [];
    if (issues.length === 0) return fail('', error.message);
    return {
      ok: false,
      issues: issues.map((issue) => ({
        severity: 'error',
        file: SITE_FILE,
        at: fieldPath(issue.path),
        message: issue.message,
      })),
    };
  }
}

/** 发布侧命令所需的环境变量名:账户标识与令牌只从环境变量读取,不接受命令行参数,不写日志。 */
export const ACCOUNT_ENV = 'CLOUDFLARE_ACCOUNT_ID';
export const TOKEN_ENV = 'CLOUDFLARE_API_TOKEN';

export type CredentialsLoad =
  | { readonly ok: true; readonly credentials: { readonly accountId: string; readonly token: string } }
  | { readonly ok: false; readonly missing: string[] };

/** 从环境变量读取 Cloudflare 的账户标识与令牌;缺哪个报哪个的**名称**。 */
export function loadCredentials(env: Readonly<Record<string, string | undefined>>): CredentialsLoad {
  const accountId = env[ACCOUNT_ENV]?.trim() ?? '';
  const token = env[TOKEN_ENV]?.trim() ?? '';
  const missing = [...(accountId === '' ? [ACCOUNT_ENV] : []), ...(token === '' ? [TOKEN_ENV] : [])];
  return missing.length > 0 ? { ok: false, missing } : { ok: true, credentials: { accountId, token } };
}
