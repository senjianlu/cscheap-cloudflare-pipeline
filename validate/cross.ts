// 跨单元的公共检查(与频道无关):唯一性、词表、引用可解析、资源引用。
import { type Vocabulary, isGitType, parseGlobalRef } from '../contract/index.ts';
import {
  assetProblem,
  assetRepoPath,
  assetUsePath,
  foreignUnitDir,
  itemAssetUses,
  navigationAssetUses,
} from './assets.ts';
import { type Issue, Issues, lineAt } from './issues.ts';
import { NAVIGATION_FILE, type Repo, type Unit, unitKey } from './repo.ts';

/** 硬引用(目标是 Git 类型)是否能在仓内找到;软引用(同步类型)只校验格式,这里一律视为可解析。 */
function resolvable(repo: Repo, type: string, key: string): boolean {
  return !isGitType(type) || repo.index.has(unitKey(type, key));
}

function checkUnique(repo: Repo, field: 'id' | 'slug', issues: Issues): void {
  const seen = new Map<string, Unit>();
  for (const unit of repo.units) {
    const key = unitKey(unit.item.type, unit.item[field]);
    const first = seen.get(key);
    if (first === undefined) seen.set(key, unit);
    else issues.error(unit.file, field, `同一类型内 ${field} 重复:${unit.item[field]} 已被 ${first.file} 使用`);
  }
}

function checkTerms(repo: Repo, unit: Unit, issues: Issues): void {
  const known = (vocabulary: Vocabulary): ReadonlySet<string> =>
    new Set(
      repo.taxonomies.filter((taxonomy) => taxonomy.vocabulary === vocabulary).flatMap((t) => Object.keys(t.terms)),
    );
  const check = (vocabulary: Vocabulary, at: string, term: string): void => {
    if (!known(vocabulary).has(term)) issues.error(unit.file, at, `词表 ${vocabulary} 里没有 ${term}`);
  };
  unit.item.authors?.forEach((term, index) => check('authors', `authors.${index}`, term));
  if (unit.item.category !== undefined) check('categories', 'category', unit.item.category);
  unit.item.tags?.forEach((term, index) => check('tags', `tags.${index}`, term));
}

function checkRefs(repo: Repo, unit: Unit, issues: Issues): void {
  unit.item.refs?.forEach((ref, index) => {
    const target = parseGlobalRef(ref.target);
    if (target !== undefined && !resolvable(repo, target.type, target.key)) {
      issues.error(unit.file, `refs.${index}.target`, `引用的单元不存在:${ref.target}`);
    }
  });
  for (const locale of unit.locales.values()) {
    for (const ref of locale.parsed?.refs ?? []) {
      if (!resolvable(repo, ref.type, ref.key)) {
        issues.error(locale.file, lineAt(ref.line), `引用的单元不存在:${ref.type}:${ref.key}`);
      }
    }
  }
}

function checkAssets(repo: Repo, unit: Unit, issues: Issues): void {
  const problemOf = (path: string | undefined): string | undefined => {
    if (path === undefined) return undefined;
    const foreign = foreignUnitDir(path, unit.dir, repo.unitDirs);
    if (foreign !== undefined) return `资源在另一个单元的目录里(${foreign}),单元只能引用自己目录下的文件:${path}`;
    return assetProblem(repo.root, path);
  };
  for (const use of itemAssetUses(unit.item)) {
    const problem = problemOf(assetUsePath(use.value, unit.dir));
    if (problem !== undefined) issues.error(unit.file, use.at, problem);
  }
  for (const locale of unit.locales.values()) {
    for (const image of locale.parsed?.images ?? []) {
      const problem = problemOf(assetRepoPath(image.source, unit.dir));
      if (problem !== undefined) issues.error(locale.file, lineAt(image.line), problem);
    }
  }
}

function checkNavigation(repo: Repo, issues: Issues): void {
  const { navigation } = repo;
  if (navigation === undefined) return;
  navigation.groups.forEach((group, groupIndex) => {
    group.pages.forEach((page, pageIndex) => {
      const target = parseGlobalRef(page);
      if (target !== undefined && !resolvable(repo, target.type, target.key)) {
        issues.error(NAVIGATION_FILE, `groups.${groupIndex}.pages.${pageIndex}`, `导航指向的页不存在:${page}`);
      }
    });
  });
  for (const use of navigationAssetUses(navigation)) {
    const path = assetUsePath(use.value, undefined);
    const problem = path === undefined ? undefined : assetProblem(repo.root, path);
    if (problem !== undefined) issues.error(NAVIGATION_FILE, use.at, problem);
  }
}

/** 公共检查:对整个仓做一次,与频道无关。 */
export function checkRepo(repo: Repo): Issue[] {
  const issues = new Issues();
  checkUnique(repo, 'id', issues);
  checkUnique(repo, 'slug', issues);
  for (const unit of repo.units) {
    checkTerms(repo, unit, issues);
    checkRefs(repo, unit, issues);
    checkAssets(repo, unit, issues);
  }
  checkNavigation(repo, issues);
  return issues.list;
}
