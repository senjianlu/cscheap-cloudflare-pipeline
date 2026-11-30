// 仓内资源引用的解析与检查:路径必须存在、不经过符号链接、扩展名在白名单内、体积不超限。
import {
  ContractError,
  type Item,
  type Navigation,
  type ParsedAssetSource,
  assetFieldsOf,
  mimeForFileName,
  parseAssetSource,
} from '../contract/index.ts';
import { inspect } from './fs.ts';
import { checkSize } from '../contract/index.ts';
import { ASSETS_DIR } from './repo.ts';

/** 资源来源 → 相对仓根的文件路径。绝对地址不是仓内资源,返回 undefined。 */
export function assetRepoPath(source: ParsedAssetSource, unitDir: string | undefined): string | undefined {
  if (source.kind === 'repo') return `${ASSETS_DIR}/${source.path}`;
  if (source.kind === 'unit' && unitDir !== undefined) return `${unitDir}/${source.path}`;
  return undefined;
}

export function fileNameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * 单元相对的资源路径是否落在另一个单元的目录里。单元的子目录里可以还有单元;
 * 子单元的目录不属于父单元,父单元不能引用其中的文件。返回那个单元的目录,没有则返回 undefined。
 */
export function foreignUnitDir(path: string, unitDir: string, unitDirs: ReadonlySet<string>): string | undefined {
  if (!path.startsWith(`${unitDir}/`)) return undefined;
  const segments = path.split('/');
  for (let length = unitDir.split('/').length + 1; length < segments.length; length += 1) {
    const dir = segments.slice(0, length).join('/');
    if (unitDirs.has(dir)) return dir;
  }
  return undefined;
}

/** 检查一个仓内资源文件;通过时返回 undefined,否则返回原因。 */
export function assetProblem(root: string, path: string): string | undefined {
  try {
    mimeForFileName(fileNameOf(path));
  } catch (error) {
    if (error instanceof ContractError) return `${error.message}:${path}`;
    throw error;
  }
  const found = inspect(root, path);
  if (found.kind === 'missing') return `资源文件不存在:${path}`;
  if (found.kind === 'symlink') return `资源路径上有符号链接(${found.at}),不读取链接目标`;
  if (found.kind !== 'file') return `资源不是普通文件:${path}`;
  const size = checkSize('asset', found.size);
  if (!size.ok) return `资源超过体积上限(${size.size} > ${size.limit} 字节):${path}`;
  return undefined;
}

export interface AssetUse {
  /** 字段路径(信封、导航)。 */
  readonly at: string;
  readonly value: string;
}

function iconUses(icon: Item['icon'], at: string): AssetUse[] {
  if (icon === undefined || icon === false || typeof icon === 'string') return [];
  const uses = [{ at: `${at}.image`, value: icon.image }];
  if (icon.imageDark !== undefined) uses.push({ at: `${at}.imageDark`, value: icon.imageDark });
  return uses;
}

/** 信封里的全部资源来源:图标、seo.ogImage 与类型在 data 里登记的资源字段。 */
export function itemAssetUses(item: Item): AssetUse[] {
  const uses = iconUses(item.icon, 'icon');
  if (item.seo?.ogImage !== undefined) uses.push({ at: 'seo.ogImage', value: item.seo.ogImage });
  const data = item.data as Record<string, unknown>;
  for (const field of assetFieldsOf(item.type)) {
    const value = data[field];
    if (typeof value === 'string') uses.push({ at: `data.${field}`, value });
  }
  return uses;
}

/** 导航分组图标里的资源来源。 */
export function navigationAssetUses(navigation: Navigation): AssetUse[] {
  return navigation.groups.flatMap((group, index) => iconUses(group.icon, `groups.${index}.icon`));
}

/** 一处资源来源对应的仓内文件路径;绝对地址或写法不合法(已由契约报错)时返回 undefined。 */
export function assetUsePath(value: string, unitDir: string | undefined): string | undefined {
  const source = parseAssetSource(value);
  return source === undefined ? undefined : assetRepoPath(source, unitDir);
}
