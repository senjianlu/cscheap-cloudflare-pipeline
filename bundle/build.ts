// 版本包的构建:对一个频道的投影做资源定稿与正文编译,生成各表的行,组装成 contract/bundle.ts 定义的版本包。
// 只在内存里组装;任何一步有错误都不产生输出,由调用方决定是否写盘。
import { type BitmapSize, bitmapSize, finalizeContentAsset } from '../compile/assets.ts';
import { type CodeHighlighter, createCodeHighlighter } from '../compile/highlight.ts';
import { compilePage } from '../compile/page.ts';
import {
  BUNDLE_TABLES,
  type BundleManifest,
  type BundleRow,
  type BundleTable,
  CONTRACT_VERSION,
  ContractError,
  type ExpectedCounts,
  type FinalizedAsset,
  bodyModeOf,
  bundleAssetPath,
  bundleObjectPath,
  bundleRowKey,
  bundleRowsPath,
  computeReleaseId,
  serializeBundleRows,
  sha256Hex,
  toEntryLocaleRow,
  toEntryRow,
  toEntryTagRows,
  toNavRows,
  toRedirectRows,
  toRefLinkRows,
  toReleaseAssetRow,
  toTaxonomyTermRows,
  utf8Bytes,
} from '../contract/index.ts';
import { assetRepoPath, assetUsePath, fileNameOf, itemAssetUses, navigationAssetUses } from '../validate/assets.ts';
import { pagePath } from '../validate/channel.ts';
import { describeReadFailure, readChecked } from '../validate/fs.ts';
import { type Issue, Issues, lineAt } from '../validate/issues.ts';
import { NAVIGATION_FILE, type Repo, unitKey } from '../validate/repo.ts';
import type { Projection } from './project.ts';

export interface BuildParams {
  /** 内容仓的提交号(40 位十六进制)。 */
  readonly commit: string;
}

export interface BuiltBundle {
  readonly manifest: BundleManifest;
  /** 包内路径 → 字节;不含 release.json。 */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export type BuildResult =
  { readonly ok: true; readonly bundle: BuiltBundle } | { readonly ok: false; readonly issues: Issue[] };

/** 行由契约的映射函数生成(带 release_id);包内行省略该列。 */
function forBundle<Row extends { release_id: string }>(row: Row): Omit<Row, 'release_id'> {
  const { release_id: _releaseId, ...rest } = row;
  return rest;
}

const NO_RELEASE = '';

/** 只做检查时代入的提交号:版本包不写盘,releaseId 不被使用。 */
const CHECK_COMMIT = '0'.repeat(40);

export function buildBundle(repo: Repo, projection: Projection, params: BuildParams): Promise<BuildResult> {
  return assemble(repo, projection, params, { rejectGenerated: true });
}

/**
 * `validate` 用:对一个频道在内存里完整执行一次编译与打包(不写盘),返回只有构建时才能发现的问题——
 * svg 的禁用内容、位图读不出宽高、编译后页对象超过体积上限等。没有问题时返回空数组。
 * 进入频道的 `generated` 类型在这里不报「尚不支持」:validate 对这类单元的行为保持现状,拒绝仍由 build 给出。
 */
export async function checkBuild(repo: Repo, projection: Projection): Promise<Issue[]> {
  const built = await assemble(repo, projection, { commit: CHECK_COMMIT }, { rejectGenerated: false });
  return built.ok ? [] : built.issues;
}

async function assemble(
  repo: Repo,
  projection: Projection,
  params: BuildParams,
  mode: { readonly rejectGenerated: boolean },
): Promise<BuildResult> {
  const issues = new Issues();
  const { contract, root } = repo;
  const { site } = contract;

  for (const unit of mode.rejectGenerated ? projection.units : []) {
    if (bodyModeOf(unit.item.type) === 'generated') {
      issues.error(
        unit.file,
        'type',
        `频道 ${projection.channel}:尚不支持构建正文由描述文件生成的类型(${unit.item.type})`,
      );
    }
  }
  if (issues.hasErrors) return { ok: false, issues: issues.list };

  // ---- 1. 资源定稿(在生成正文 AST 之前) ----
  const assets = new Map<string, FinalizedAsset | undefined>();
  const finalize = async (path: string | undefined, file: string, at: string): Promise<FinalizedAsset | undefined> => {
    if (path === undefined) return undefined;
    if (assets.has(path)) return assets.get(path);
    let asset: FinalizedAsset | undefined;
    const read = readChecked(root, path, 'asset');
    if (!read.ok) {
      issues.error(file, at, `资源 ${path}:${describeReadFailure(read)}`);
    } else {
      const outcome = await finalizeContentAsset(fileNameOf(path), read.bytes);
      if (outcome.ok) asset = outcome.asset;
      else issues.error(file, at, `资源 ${path}:${outcome.message}`);
    }
    assets.set(path, asset);
    return asset;
  };
  const sizes = new Map<string, BitmapSize>();
  for (const unit of projection.units) {
    for (const use of itemAssetUses(unit.item)) await finalize(assetUsePath(use.value, unit.dir), unit.file, use.at);
    for (const locale of unit.locales.values()) {
      for (const image of locale.parsed?.images ?? []) {
        const path = assetRepoPath(image.source, unit.dir);
        const asset = await finalize(path, locale.file, lineAt(image.line));
        if (path === undefined || asset === undefined || sizes.has(path)) continue;
        const size = bitmapSize(asset);
        sizes.set(path, size);
        if (size.kind === 'unreadable')
          issues.error(locale.file, lineAt(image.line), `资源 ${path}:无法读出图片的宽高`);
      }
    }
  }
  for (const use of projection.navigation === undefined ? [] : navigationAssetUses(projection.navigation)) {
    await finalize(assetUsePath(use.value, undefined), NAVIGATION_FILE, use.at);
  }
  if (issues.hasErrors) return { ok: false, issues: issues.list };

  const resolverFor =
    (unitDir: string | undefined) =>
    (source: string): string => {
      const path = assetUsePath(source, unitDir);
      const asset = path === undefined ? undefined : assets.get(path);
      if (asset === undefined) throw new ContractError('asset_unresolved', `资源未定稿:${source}`);
      return asset.ref;
    };

  // ---- 2. 各表的行与正文对象 ----
  const rows: { [T in BundleTable]: BundleRow<T>[] } = {
    entries: [],
    entry_locales: [],
    entry_tags: [],
    links: [],
    redirects: [],
    release_assets: [],
    taxonomy_terms: [],
    nav: [],
  };
  const objects = new Map<string, Uint8Array>();
  // 引用边按 links 表的完整主键归并:主键相同的只记一条。
  const links = new Map<string, BundleRow<'links'>>();
  const addLink = (row: BundleRow<'links'>): void => {
    const key = JSON.stringify(bundleRowKey('links', row));
    if (!links.has(key)) links.set(key, row);
  };

  let highlighter: CodeHighlighter | undefined;
  const lazyHighlighter: CodeHighlighter = {
    async highlight(code, lang) {
      highlighter ??= await createCodeHighlighter();
      return highlighter.highlight(code, lang);
    },
  };

  for (const unit of projection.units) {
    const { item } = unit;
    rows.entries.push(forBundle(toEntryRow(NO_RELEASE, item, resolverFor(unit.dir))));
    rows.entry_tags.push(...toEntryTagRows(NO_RELEASE, item).map(forBundle));
    for (const row of toRefLinkRows(NO_RELEASE, item)) addLink(forBundle(row));

    const locales = [...unit.locales.values()].sort((a, b) => (a.locale < b.locale ? -1 : 1));
    for (const locale of locales) {
      let objectSha256: string | null = null;
      if (locale.parsed !== undefined) {
        const outcome = await compilePage(
          { type: item.type, id: item.id, locale: locale.locale, parsed: locale.parsed },
          {
            highlighter: lazyHighlighter,
            resolveLink(type, key) {
              const target = projection.index.get(unitKey(type, key));
              if (target === undefined) return undefined;
              // 目标没有该语言(或该语言已过期)时退到 defaultLocale。
              return pagePath(repo, target, target.locales.has(locale.locale) ? locale.locale : site.defaultLocale);
            },
            resolveImage(source) {
              const path = assetRepoPath(source, unit.dir);
              const asset = path === undefined ? undefined : assets.get(path);
              if (path === undefined || asset === undefined) return undefined;
              const size = sizes.get(path);
              return size?.kind === 'bitmap'
                ? { ref: asset.ref, width: size.width, height: size.height }
                : { ref: asset.ref };
            },
          },
        );
        if (!outcome.ok) {
          for (const problem of outcome.problems) issues.error(locale.file, problem.at, problem.message);
          continue;
        }
        objects.set(outcome.sha256, outcome.bytes);
        objectSha256 = outcome.sha256;
        for (const ref of locale.parsed.refs) {
          addLink({
            source_type: item.type,
            source_id: item.id,
            source_locale: locale.locale,
            target_type: ref.type,
            target_key: ref.key,
            rel: 'mentions',
          });
        }
      }
      rows.entry_locales.push(
        forBundle(toEntryLocaleRow(NO_RELEASE, item, locale.locale, locale.frontmatter, objectSha256)),
      );
    }
  }
  if (issues.hasErrors) return { ok: false, issues: issues.list };

  rows.links.push(...links.values());
  rows.taxonomy_terms.push(
    ...repo.taxonomies.flatMap((taxonomy) => toTaxonomyTermRows(NO_RELEASE, taxonomy).map(forBundle)),
  );
  if (repo.redirects !== undefined) rows.redirects.push(...toRedirectRows(NO_RELEASE, repo.redirects).map(forBundle));
  if (projection.navigation !== undefined) {
    rows.nav.push(...toNavRows(NO_RELEASE, projection.navigation, site, resolverFor(undefined)).map(forBundle));
  }
  // 资源清单按 (摘要, 文件名) 归并:多处引用同一文件只记一条,内容相同而文件名不同记为两条。
  const finalized = new Map<string, FinalizedAsset>();
  for (const asset of assets.values()) {
    if (asset !== undefined) finalized.set(bundleAssetPath(asset.sha256, asset.name), asset);
  }
  rows.release_assets.push(...[...finalized.values()].map((asset) => forBundle(toReleaseAssetRow(NO_RELEASE, asset))));

  // ---- 3. 组装 ----
  const files = new Map<string, Uint8Array>();
  try {
    for (const table of BUNDLE_TABLES) {
      files.set(bundleRowsPath(table), utf8Bytes(serializeBundleRows(table, rows[table] as BundleRow[])));
    }
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    issues.error('', '', `生成的行不符合契约:${error.message}`);
    return { ok: false, issues: issues.list };
  }
  for (const [sha256, bytes] of objects) files.set(bundleObjectPath(sha256), bytes);
  for (const [path, asset] of finalized) files.set(path, asset.bytes);

  const expected: ExpectedCounts = {
    entries: rows.entries.length,
    entry_locales: rows.entry_locales.length,
    entry_tags: rows.entry_tags.length,
    links: rows.links.length,
    redirects: rows.redirects.length,
    release_assets: rows.release_assets.length,
    taxonomy_terms: rows.taxonomy_terms.length,
    nav: rows.nav.length,
    objects: objects.size,
  };
  const listed = await Promise.all(
    [...files]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(async ([path, bytes]) => ({ path, sha256: await sha256Hex(bytes), size: bytes.byteLength })),
  );
  const rest = {
    source: site.source,
    channel: projection.channel,
    commit: params.commit,
    contractVersion: CONTRACT_VERSION,
    site: contract.snapshot(),
    expected,
    files: listed,
  } satisfies Omit<BundleManifest, 'releaseId'>;
  return { ok: true, bundle: { manifest: { releaseId: await computeReleaseId(rest), ...rest }, files } };
}
