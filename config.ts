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
