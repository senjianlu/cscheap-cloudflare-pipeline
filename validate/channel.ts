// 按频道的检查:对一个频道做投影之后,检查硬引用是否都在频道内、最终页面路径是否互不相同,
// 并把被滤除的导航条目报成警告。
import type { Projection } from '../bundle/project.ts';
import { buildUrl, isGitType, parseGlobalRef } from '../contract/index.ts';
import { type Issue, Issues, lineAt } from './issues.ts';
import { NAVIGATION_FILE, type Repo, type Unit, unitKey } from './repo.ts';

/** 某个单元在某种语言下的最终页面路径;类型未配置 urlPattern 时返回 undefined。 */
export function pagePath(repo: Repo, unit: Pick<Unit, 'item'>, locale: string): string | undefined {
  const settings = repo.contract.site.types[unit.item.type];
  if (settings === undefined) return undefined;
  return buildUrl(settings.urlPattern, { locale, slug: unit.item.slug, id: unit.item.id });
}

export function checkChannel(repo: Repo, projection: Projection): Issue[] {
  const issues = new Issues();
  const prefix = `频道 ${projection.channel}:`;

  // 仓内存在、但不在该频道的 Git 单元(不存在的目标由公共检查报告)。
  const outside = (type: string, key: string): boolean =>
    isGitType(type) && repo.index.has(unitKey(type, key)) && !projection.index.has(unitKey(type, key));

  const paths = new Map<string, string>();
  for (const unit of projection.units) {
    unit.item.refs?.forEach((ref, index) => {
      const target = parseGlobalRef(ref.target);
      if (target !== undefined && outside(target.type, target.key)) {
        issues.error(unit.file, `refs.${index}.target`, `${prefix}引用的单元不在该频道内:${ref.target}`);
      }
    });
    for (const locale of unit.locales.values()) {
      for (const ref of locale.parsed?.refs ?? []) {
        if (outside(ref.type, ref.key)) {
          issues.error(locale.file, lineAt(ref.line), `${prefix}引用的单元不在该频道内:${ref.type}:${ref.key}`);
        }
      }
      const path = pagePath(repo, unit, locale.locale);
      if (path === undefined) continue;
      const first = paths.get(path);
      if (first === undefined) paths.set(path, locale.file);
      else issues.error(locale.file, '', `${prefix}页面路径 ${path} 与 ${first} 相同`);
    }
  }

  for (const dropped of projection.droppedPages) {
    issues.warning(
      NAVIGATION_FILE,
      `groups.${dropped.group}.pages.${dropped.page}`,
      `${prefix}导航指向的页不在该频道内,已从该频道的导航中去掉:${dropped.ref}`,
    );
  }
  return issues.list;
}
