// 版本包:校验 / 编译(构建方)与发布(发布方)之间的唯一接口。
// 构建方只写「由内容决定」的数据;releases 行的 created_at / status / assets_verified、整张 channel_pointers
// 与 R2 上的清单文件由发布方补齐,不在包内。因此包里没有时间戳,同一输入的输出逐字节相同。
//
// 目录结构:
//   release.json                 清单(本文件的 BundleManifest)
//   rows/<表名>.ndjson           八张带 release_id 的表;一行一条规范 JSON,按主键排序,省略 release_id 列
//   objects/<sha256>.json        页对象的规范序列化;文件名即内容摘要
//   assets/<sha256>/<文件名>     定稿后的资源字节;路径即 R2 键
import { z } from 'zod';
import { CONTRACT_VERSION, ContractError, Sha256, ShortName, canonicalJson, utf8Bytes } from './primitives.ts';
import {
  EntryLocaleRow,
  EntryRow,
  EntryTagRow,
  ExpectedCounts,
  LinkRow,
  NavRow,
  RELEASE_SCOPED_TABLES,
  RedirectRow,
  ReleaseAssetRow,
  ReleaseRow,
  TABLES,
  TaxonomyTermRow,
} from './release.ts';
import { SiteSnapshot } from './site.ts';
import { ASSET_FILE_NAME_BODY, assetKey, sha256Hex } from './storage.ts';

export const BUNDLE_MANIFEST_FILE = 'release.json';
export const BUNDLE_ROWS_DIR = 'rows';
export const BUNDLE_OBJECTS_DIR = 'objects';

/** 包内的表 = 带 release_id 的各表。 */
export const BUNDLE_TABLES = RELEASE_SCOPED_TABLES;
export type BundleTable = (typeof BUNDLE_TABLES)[number];

/** 包内行的 schema:由契约既有的行 schema 派生,仅省略 release_id(发布方写入时统一补上)。 */
export const BUNDLE_ROW_SCHEMAS = {
  entries: EntryRow.omit({ release_id: true }),
  entry_locales: EntryLocaleRow.omit({ release_id: true }),
  entry_tags: EntryTagRow.omit({ release_id: true }),
  links: LinkRow.omit({ release_id: true }),
  redirects: RedirectRow.omit({ release_id: true }),
  release_assets: ReleaseAssetRow.omit({ release_id: true }),
  taxonomy_terms: TaxonomyTermRow.omit({ release_id: true }),
  nav: NavRow.omit({ release_id: true }),
} as const satisfies Record<BundleTable, z.ZodType>;

export type BundleRow<T extends BundleTable = BundleTable> = z.infer<(typeof BUNDLE_ROW_SCHEMAS)[T]>;

// ---- 包内路径 ----

export function bundleRowsPath(table: BundleTable): string {
  if (!(BUNDLE_TABLES as readonly string[]).includes(table)) {
    throw new ContractError('invalid_bundle_table', '不是版本包里的表');
  }
  return `${BUNDLE_ROWS_DIR}/${table}.ndjson`;
}

export function bundleObjectPath(sha256: string): string {
  if (!Sha256.safeParse(sha256).success) throw new ContractError('invalid_sha256', '摘要必须是 64 位小写十六进制');
  return `${BUNDLE_OBJECTS_DIR}/${sha256}.json`;
}

/** 资源在包内的路径,与它的 R2 键相同。 */
export function bundleAssetPath(sha256: string, fileName: string): string {
  return assetKey(sha256, fileName);
}

const ROWS_PATH = `${BUNDLE_ROWS_DIR}\\/(?:${BUNDLE_TABLES.join('|')})\\.ndjson`;
const OBJECT_PATH = `${BUNDLE_OBJECTS_DIR}\\/[0-9a-f]{64}\\.json`;
const ASSET_PATH = `assets\\/[0-9a-f]{64}\\/${ASSET_FILE_NAME_BODY}`;
export const BUNDLE_FILE_PATH_PATTERN = new RegExp(`^(?:${ROWS_PATH}|${OBJECT_PATH}|${ASSET_PATH})$`);

// ---- 清单 ----

export const BundleFile = z.strictObject({
  path: z.string().regex(BUNDLE_FILE_PATH_PATTERN, '不是版本包里的合法路径'),
  sha256: Sha256,
  size: z.number().int().min(0),
});
export type BundleFile = z.infer<typeof BundleFile>;

/** `release.json`。`files` 列出包内除清单自身以外的每个文件,按路径升序。 */
export const BundleManifest = z.strictObject({
  releaseId: Sha256,
  source: ShortName,
  channel: ShortName,
  commit: ReleaseRow.shape.commit_sha,
  contractVersion: z.literal(CONTRACT_VERSION),
  site: SiteSnapshot,
  /** 沿用 releases.expected 的计数结构:八张表的行数与对象数。 */
  expected: ExpectedCounts,
  files: z.array(BundleFile),
});
export type BundleManifest = z.infer<typeof BundleManifest>;

/**
 * 版本标识:对「去掉 releaseId 字段的清单」做规范序列化后的 sha256。
 * 清单里有来源、频道、提交号、契约版本、site 快照与每个文件的摘要,任何一项不同都得到不同的标识。
 */
export async function computeReleaseId(manifest: Omit<BundleManifest, 'releaseId'>): Promise<string> {
  const rest: Record<string, unknown> = { ...manifest };
  delete rest['releaseId'];
  return sha256Hex(utf8Bytes(canonicalJson(rest)));
}

/** 清单的序列化:规范 JSON。发布方写到 R2 的清单文件内容与它相同。 */
export function serializeBundleManifest(manifest: BundleManifest): string {
  return canonicalJson(manifest);
}

// ---- 行文件 ----

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 包内行的主键(不含 release_id),按契约的列顺序。 */
export function bundleRowKey(table: BundleTable, row: Record<string, unknown>): string[] {
  return TABLES[table].primaryKey.filter((column) => column !== 'release_id').map((column) => String(row[column]));
}

function compareKeys(a: readonly string[], b: readonly string[]): number {
  for (let index = 0; index < a.length; index += 1) {
    const order = compareText(a[index] ?? '', b[index] ?? '');
    if (order !== 0) return order;
  }
  return 0;
}

/**
 * 行 → ndjson 文本:每行校验后按规范 JSON 写一行,行按主键升序。主键重复时抛错
 * (同一主键的行必须先由构建方归并)。空表得到空文本。
 */
export function serializeBundleRows<T extends BundleTable>(table: T, rows: readonly BundleRow<T>[]): string {
  const schema: z.ZodType = BUNDLE_ROW_SCHEMAS[table];
  const keyed = rows.map((row) => {
    const parsed = schema.safeParse(row);
    if (!parsed.success) throw new ContractError('invalid_bundle_row', `${table} 的行不符合契约`);
    return { key: bundleRowKey(table, row), line: canonicalJson(parsed.data) };
  });
  keyed.sort((a, b) => compareKeys(a.key, b.key));
  keyed.forEach((entry, index) => {
    const previous = keyed[index - 1];
    if (previous !== undefined && compareKeys(previous.key, entry.key) === 0) {
      throw new ContractError('duplicate_bundle_row', `${table} 的行主键重复`);
    }
  });
  return keyed.map((entry) => `${entry.line}\n`).join('');
}

/** ndjson 文本 → 行;任一行不合法、未按主键升序或主键重复时抛错。 */
export function parseBundleRows<T extends BundleTable>(table: T, text: string): BundleRow<T>[] {
  const schema: z.ZodType = BUNDLE_ROW_SCHEMAS[table];
  if (text === '') return [];
  if (!text.endsWith('\n')) throw new ContractError('invalid_bundle_rows', `${table} 的行文件必须以换行结尾`);
  const rows: BundleRow<T>[] = [];
  let previous: string[] | undefined;
  for (const line of text.slice(0, -1).split('\n')) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ContractError('invalid_bundle_rows', `${table} 的行文件含无法解析的行`);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ContractError('invalid_bundle_rows', `${table} 的行不符合契约`);
    const row = parsed.data as BundleRow<T>;
    const key = bundleRowKey(table, row);
    if (previous !== undefined && compareKeys(previous, key) >= 0) {
      throw new ContractError('invalid_bundle_rows', `${table} 的行未按主键升序或主键重复`);
    }
    previous = key;
    rows.push(row);
  }
  return rows;
}

/** 发布方写入前补上 release_id,得到契约既有的行。 */
export function withReleaseId<Row extends Record<string, unknown>>(
  releaseId: string,
  row: Row,
): Row & { release_id: string } {
  return { release_id: releaseId, ...row };
}

// ---- 读包与核对 ----

/** 读取一个版本包所需的最小接口;路径用 `/` 分隔、相对包根。由调用方按自己的运行环境实现。 */
export interface BundleReader {
  /** 包内全部文件的路径(含 release.json)。 */
  list(): Promise<readonly string[]>;
  read(path: string): Promise<Uint8Array>;
}

export type BundleVerification =
  | { readonly ok: true; readonly manifest: BundleManifest }
  | { readonly ok: false; readonly problems: readonly string[] };

const decoder = new TextDecoder('utf-8', { fatal: true });

function decode(bytes: Uint8Array): string | undefined {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * 发布方读包时必须先调用:核对清单的结构与 releaseId、包内文件集合与清单一致、每个文件的摘要与大小、
 * 各表行数与对象数等于 expected、资源文件与 release_assets 一一对应、译文行引用的正文对象都在包内。
 * 任一项不符即返回 `ok: false` 与问题清单,发布方必须拒绝该包。
 */
export async function verifyBundle(reader: BundleReader): Promise<BundleVerification> {
  const problems: string[] = [];
  const listed = [...(await reader.list())].sort(compareText);
  if (!listed.includes(BUNDLE_MANIFEST_FILE)) return { ok: false, problems: [`缺少 ${BUNDLE_MANIFEST_FILE}`] };

  const manifestText = decode(await reader.read(BUNDLE_MANIFEST_FILE));
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(manifestText ?? '');
  } catch {
    return { ok: false, problems: [`${BUNDLE_MANIFEST_FILE} 无法解析`] };
  }
  const parsed = BundleManifest.safeParse(manifestValue);
  if (!parsed.success) return { ok: false, problems: [`${BUNDLE_MANIFEST_FILE} 不符合契约`] };
  const manifest = parsed.data;
  if (manifestText !== serializeBundleManifest(manifest)) problems.push(`${BUNDLE_MANIFEST_FILE} 不是规范序列化`);

  const { releaseId, ...rest } = manifest;
  if ((await computeReleaseId(rest)) !== releaseId) problems.push('releaseId 与清单内容不符');

  // 文件集合:清单按路径升序、不重复,且与包内实际文件完全一致。
  const declared = manifest.files.map((file) => file.path);
  if (declared.some((path, index) => index > 0 && compareText(declared[index - 1] ?? '', path) >= 0)) {
    problems.push('清单的 files 未按路径升序或有重复');
  }
  const actual = listed.filter((path) => path !== BUNDLE_MANIFEST_FILE);
  const declaredSet = new Set(declared);
  const actualSet = new Set(actual);
  for (const path of actual) if (!declaredSet.has(path)) problems.push(`包内有清单未列出的文件:${path}`);
  for (const path of declared) if (!actualSet.has(path)) problems.push(`清单列出的文件不存在:${path}`);
  for (const table of BUNDLE_TABLES) {
    if (!declaredSet.has(bundleRowsPath(table))) problems.push(`清单缺少行文件:${bundleRowsPath(table)}`);
  }
  if (problems.length > 0) return { ok: false, problems };

  // 每个文件的摘要与大小。
  const texts = new Map<string, string>();
  for (const file of manifest.files) {
    const bytes = await reader.read(file.path);
    if (bytes.byteLength !== file.size) problems.push(`文件大小与清单不符:${file.path}`);
    const digest = await sha256Hex(bytes);
    if (digest !== file.sha256) problems.push(`文件摘要与清单不符:${file.path}`);
    if (file.path.startsWith(`${BUNDLE_OBJECTS_DIR}/`) && file.path !== bundleObjectPath(digest)) {
      problems.push(`正文对象的文件名不是内容摘要:${file.path}`);
    }
    if (file.path.startsWith(`${BUNDLE_ROWS_DIR}/`)) {
      const text = decode(bytes);
      if (text === undefined) problems.push(`行文件不是 UTF-8:${file.path}`);
      else texts.set(file.path, text);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  // 行数、对象数、资源与引用。
  const rows = {} as { [T in BundleTable]: BundleRow<T>[] };
  for (const table of BUNDLE_TABLES) {
    try {
      (rows[table] as BundleRow[]) = parseBundleRows(table, texts.get(bundleRowsPath(table)) ?? '');
    } catch (error) {
      problems.push(error instanceof ContractError ? error.message : `${table} 的行文件无法读取`);
      continue;
    }
    if (rows[table].length !== manifest.expected[table]) problems.push(`${table} 的行数与 expected 不符`);
  }
  if (problems.length > 0) return { ok: false, problems };

  const objectPaths = new Set(declared.filter((path) => path.startsWith(`${BUNDLE_OBJECTS_DIR}/`)));
  if (objectPaths.size !== manifest.expected.objects) problems.push('正文对象数与 expected.objects 不符');
  const referenced = new Set<string>();
  for (const row of rows.entry_locales) {
    if (row.object_sha256 === null) continue;
    referenced.add(bundleObjectPath(row.object_sha256));
    if (!objectPaths.has(bundleObjectPath(row.object_sha256))) {
      problems.push(`译文行引用的正文对象不在包内:${row.object_sha256}`);
    }
  }
  for (const path of objectPaths) if (!referenced.has(path)) problems.push(`正文对象未被任何译文行引用:${path}`);

  const assetPaths = new Set(declared.filter((path) => path.startsWith('assets/')));
  if (assetPaths.size !== rows.release_assets.length) problems.push('资源文件数与 release_assets 的行数不符');
  const sizes = new Map(manifest.files.map((file) => [file.path, file.size]));
  for (const row of rows.release_assets) {
    const path = bundleAssetPath(row.sha256, row.name);
    if (!assetPaths.has(path)) problems.push(`release_assets 的资源不在包内:${path}`);
    else if (sizes.get(path) !== row.size) problems.push(`资源大小与 release_assets 不符:${path}`);
  }

  return problems.length > 0 ? { ok: false, problems } : { ok: true, manifest };
}
