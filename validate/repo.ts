// 读仓:发现单元、逐文件查体积并按契约解析、做单元内的检查,得到后续检查与编译共用的仓模型。
//
// 目录约定:site.json 在仓根;content/ 下含有 item.json 的目录就是一个单元,单元内除 item.json 外是
// 各语言正文文件 <locale>.mdx 与该单元的资源文件;taxonomy/、redirects.json、navigation.json、assets/ 在仓根。
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { type ParsedBody, parseBody } from '../compile/parse.ts';
import { loadSite } from '../config.ts';
import {
  type Contract,
  type Frontmatter,
  type GitTypeKey,
  type Item,
  LOCALE_PATTERN,
  type Navigation,
  type Redirects,
  type SizeKind,
  type Taxonomy,
  VOCABULARIES,
  bodyModeOf,
  checkSize,
  isEmptyBody,
} from '../contract/index.ts';
import { decodeUtf8, describeReadFailure, inspect, listDirectory, readChecked } from './fs.ts';
import { type Issue, Issues, fieldPath, lineAt } from './issues.ts';

export const CONTENT_DIR = 'content';
export const TAXONOMY_DIR = 'taxonomy';
export const ASSETS_DIR = 'assets';
export const ITEM_FILE = 'item.json';
export const REDIRECTS_FILE = 'redirects.json';
export const NAVIGATION_FILE = 'navigation.json';
const BODY_EXTENSION = '.mdx';

/** 过期译文的警告原因。`validate --strict` 只把这一种警告当作失败(按原因识别,问题清单的形状不变)。 */
export const STALE_TRANSLATION_MESSAGE = '译文已过期(sourceDigest 不等于主稿全文的摘要),该语言不发布';

export interface LocaleFile {
  readonly locale: string;
  /** 相对仓根的路径。 */
  readonly file: string;
  readonly frontmatter: Frontmatter;
  /** frontmatter 之后的正文原文。 */
  readonly body: string;
  /** 正文草稿;正文为空时没有。 */
  readonly parsed?: ParsedBody;
}

export interface Unit {
  /** 单元目录,相对仓根。 */
  readonly dir: string;
  /** item.json 的路径,相对仓根。 */
  readonly file: string;
  readonly item: Item;
  /** 有效的语言文件(不含过期译文),按语言标签索引。 */
  readonly locales: ReadonlyMap<string, LocaleFile>;
}

export interface Repo {
  readonly root: string;
  readonly contract: Contract;
  /** 按 (类型, id, 目录) 排序。 */
  readonly units: readonly Unit[];
  /** content/ 下全部单元目录(含 item.json 不合法、未能载入的单元)。 */
  readonly unitDirs: ReadonlySet<string>;
  /** `<类型>:<id>` → 单元(id 重复时取排序靠前的那个)。 */
  readonly index: ReadonlyMap<string, Unit>;
  readonly taxonomies: readonly Taxonomy[];
  readonly redirects?: Redirects;
  readonly navigation?: Navigation;
}

export type RepoLoad =
  | { readonly ok: true; readonly repo: Repo; readonly issues: Issue[] }
  | { readonly ok: false; readonly issues: Issue[] };

export function unitKey(type: string, id: string): string {
  return `${type}:${id}`;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 读一个 JSON 文件并按 schema 校验;问题记入清单,失败返回 undefined。 */
function readJson<T>(root: string, file: string, kind: SizeKind, schema: z.ZodType<T>, issues: Issues): T | undefined {
  const read = readChecked(root, file, kind);
  if (!read.ok) {
    issues.error(file, '', describeReadFailure(read));
    return undefined;
  }
  const text = decodeUtf8(read.bytes);
  if (text === undefined) {
    issues.error(file, '', '不是合法的 UTF-8 文本');
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    issues.error(file, '', '不是合法的 JSON');
    return undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) issues.error(file, fieldPath(issue.path), issue.message);
    return undefined;
  }
  return parsed.data;
}

// ---- 正文文件 ----

const FRONTMATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

interface RawLocaleFile {
  readonly file: string;
  readonly digest: string;
  readonly frontmatter: unknown;
  readonly body: string;
  /** 正文之前的行数。 */
  readonly lineOffset: number;
}

function readLocaleFile(root: string, file: string, issues: Issues): RawLocaleFile | undefined {
  const read = readChecked(root, file, 'body');
  if (!read.ok) {
    issues.error(file, '', describeReadFailure(read));
    return undefined;
  }
  const text = decodeUtf8(read.bytes);
  if (text === undefined) {
    issues.error(file, '', '不是合法的 UTF-8 文本');
    return undefined;
  }
  const match = FRONTMATTER.exec(text);
  if (match === null) {
    issues.error(file, lineAt(1), '正文文件必须以 frontmatter(--- 包围的 YAML)开头');
    return undefined;
  }
  const frontmatterText = match[1] ?? '';
  const size = checkSize('frontmatter', frontmatterText);
  if (!size.ok) {
    issues.error(file, 'frontmatter', `超过体积上限(${size.size} > ${size.limit} 字节)`);
    return undefined;
  }
  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(frontmatterText);
  } catch {
    issues.error(file, 'frontmatter', '不是合法的 YAML');
    return undefined;
  }
  return {
    file,
    digest: sha256(read.bytes),
    frontmatter: frontmatter ?? {},
    body: text.slice(match[0].length),
    lineOffset: match[0].split('\n').length - 1,
  };
}

// ---- 单元 ----

function loadUnit(root: string, dir: string, contract: Contract, issues: Issues): Unit | undefined {
  const file = `${dir}/${ITEM_FILE}`;
  const entries = listDirectory(root, dir);

  // 符号链接已由 scanRepo 统一报告;item.json 自身是符号链接时不再读取。
  const itemEntry = entries.find((entry) => entry.name === ITEM_FILE);
  const item = itemEntry?.kind === 'symlink' ? undefined : readJson(root, file, 'item', contract.item, issues);

  const raw = new Map<string, RawLocaleFile>();
  const broken = new Set<string>();
  for (const entry of entries) {
    if (!entry.name.endsWith(BODY_EXTENSION) || entry.kind === 'directory') continue;
    const locale = entry.name.slice(0, -BODY_EXTENSION.length);
    const path = `${dir}/${entry.name}`;
    if (entry.kind !== 'file') {
      // 符号链接已在上面报过;这里只记下该语言文件不可用,避免再报一次「缺少主稿」。
      if (entry.kind !== 'symlink') issues.error(path, '', '不是普通文件');
      broken.add(locale);
      continue;
    }
    if (!LOCALE_PATTERN.test(locale)) {
      issues.error(path, '', '正文文件名必须是 <语言标签>.mdx');
      continue;
    }
    const loaded = readLocaleFile(root, path, issues);
    if (loaded === undefined) broken.add(locale);
    else raw.set(locale, loaded);
  }
  if (item === undefined) return undefined;

  const type: GitTypeKey = item.type;
  const { defaultLocale } = contract.site;
  const files = Object.fromEntries(
    [...raw].map(([locale, loaded]) => [locale, { frontmatter: loaded.frontmatter, body: loaded.body }]),
  );
  const rejected = new Set<string>(broken);
  const checked = contract.localeFiles(type).safeParse(files);
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      const [locale, ...rest] = issue.path.map(String);
      if (locale === undefined) continue;
      // 主稿文件存在但自身有问题时,已经报过它的问题,不再重复报「缺少主稿」。
      if (rest.length === 0 && !raw.has(locale) && broken.has(locale)) continue;
      rejected.add(locale);
      issues.error(`${dir}/${locale}${BODY_EXTENSION}`, rest.join('.'), issue.message);
    }
  }

  const locales = new Map<string, LocaleFile>();
  if (bodyModeOf(type) === 'generated') return { dir, file, item, locales };

  // 过期译文:sourceDigest 不等于主稿全文摘要。给出警告,该语言按「不存在」处理。
  const main = rejected.has(defaultLocale) ? undefined : raw.get(defaultLocale);
  for (const [locale, loaded] of [...raw].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (rejected.has(locale)) continue;
    const frontmatter = loaded.frontmatter as Frontmatter;
    if (locale !== defaultLocale) {
      if (main === undefined) continue;
      if (frontmatter.sourceDigest !== main.digest) {
        issues.warning(loaded.file, 'frontmatter.sourceDigest', STALE_TRANSLATION_MESSAGE);
        continue;
      }
    }
    if (isEmptyBody(loaded.body)) {
      locales.set(locale, { locale, file: loaded.file, frontmatter, body: loaded.body });
      continue;
    }
    const parsed = parseBody(loaded.body, loaded.lineOffset);
    for (const problem of parsed.problems) issues.error(loaded.file, lineAt(problem.line), problem.message);
    locales.set(locale, { locale, file: loaded.file, frontmatter, body: loaded.body, parsed });
  }
  return { dir, file, item, locales };
}

const LINK_MESSAGE = '是符号链接,不读取链接目标';

/**
 * 不跟随链接地扫描仓内参与约定的位置:content/、assets/、taxonomy/ 三个目录与仓根的 redirects.json、
 * navigation.json(site.json 在读取时检查)。任何位置的符号链接都报错;只列目录,不读文件内容。
 * 返回 content/ 下全部单元目录:含有 item.json 的目录就是单元,单元的子目录里可以还有单元。
 */
function scanRepo(root: string, issues: Issues): string[] {
  const units: string[] = [];
  for (const file of [REDIRECTS_FILE, NAVIGATION_FILE]) {
    if (inspect(root, file).kind === 'symlink') issues.error(file, '', LINK_MESSAGE);
  }
  for (const top of [CONTENT_DIR, ASSETS_DIR, TAXONOMY_DIR]) {
    const found = inspect(root, top);
    if (found.kind === 'missing') continue;
    if (found.kind === 'symlink') {
      issues.error(top, '', LINK_MESSAGE);
      continue;
    }
    if (found.kind !== 'directory') {
      if (top === CONTENT_DIR) issues.error(top, '', '必须是目录');
      continue;
    }
    const pending = [top];
    while (pending.length > 0) {
      const dir = pending.pop();
      if (dir === undefined) break;
      const entries = listDirectory(root, dir);
      if (top === CONTENT_DIR && entries.some((entry) => entry.name === ITEM_FILE)) units.push(dir);
      for (const entry of entries) {
        if (entry.kind === 'symlink') issues.error(`${dir}/${entry.name}`, '', LINK_MESSAGE);
        else if (entry.kind === 'directory') pending.push(`${dir}/${entry.name}`);
      }
    }
  }
  return units.sort();
}

function compareUnits(a: Unit, b: Unit): number {
  const left = [a.item.type, a.item.id, a.dir];
  const right = [b.item.type, b.item.id, b.dir];
  for (let index = 0; index < left.length; index += 1) {
    const x = left[index] ?? '';
    const y = right[index] ?? '';
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 读入一个内容仓(单文件与单元内两层检查)。site.json 不合法时无法继续,返回 `ok: false`。 */
export function loadRepo(root: string): RepoLoad {
  const site = loadSite(root);
  if (!site.ok) return { ok: false, issues: site.issues };
  const { contract } = site;
  const issues = new Issues();

  const unitDirs = scanRepo(root, issues);
  // 符号链接已由 scanRepo 报告,这里按「不可用」跳过,不重复报。
  const unavailable = (file: string): boolean => ['missing', 'symlink'].includes(inspect(root, file).kind);

  const taxonomies: Taxonomy[] = [];
  for (const vocabulary of VOCABULARIES) {
    const file = `${TAXONOMY_DIR}/${vocabulary}.json`;
    if (unavailable(file)) continue;
    const taxonomy = readJson(root, file, 'taxonomy', contract.taxonomy, issues);
    if (taxonomy === undefined) continue;
    if (taxonomy.vocabulary !== vocabulary) {
      issues.error(file, 'vocabulary', `必须等于文件名对应的词表 ${vocabulary}`);
      continue;
    }
    taxonomies.push(taxonomy);
  }
  const redirects = unavailable(REDIRECTS_FILE)
    ? undefined
    : readJson(root, REDIRECTS_FILE, 'redirects', contract.redirects, issues);
  const navigation = unavailable(NAVIGATION_FILE)
    ? undefined
    : readJson(root, NAVIGATION_FILE, 'navigation', contract.navigation, issues);

  const units = unitDirs
    .map((dir) => loadUnit(root, dir, contract, issues))
    .filter((unit): unit is Unit => unit !== undefined)
    .sort(compareUnits);
  const index = new Map<string, Unit>();
  for (const unit of units) {
    const key = unitKey(unit.item.type, unit.item.id);
    if (!index.has(key)) index.set(key, unit);
  }

  return {
    ok: true,
    repo: {
      root,
      contract,
      units,
      unitDirs: new Set(unitDirs),
      index,
      taxonomies,
      ...(redirects === undefined ? {} : { redirects }),
      ...(navigation === undefined ? {} : { navigation }),
    },
    issues: issues.list,
  };
}
