// 频道投影:哪些单元进入某个频道,以及该频道的导航(滤除指向频道外 Git 单元的条目)。
import { type Navigation, isGitType, parseGlobalRef } from '../contract/index.ts';
import { type Repo, type Unit, unitKey } from '../validate/repo.ts';

export interface DroppedNavPage {
  readonly group: number;
  readonly page: number;
  readonly ref: string;
}

export interface Projection {
  readonly channel: string;
  /** 进入该频道的单元(stage 在该频道的准入列表内),顺序同仓模型。 */
  readonly units: readonly Unit[];
  /** `<类型>:<id>` → 进入该频道的单元。 */
  readonly index: ReadonlyMap<string, Unit>;
  /** 该频道的导航;仓里没有 navigation.json 时没有。 */
  readonly navigation?: Navigation;
  /** 被滤除的导航条目(位置按原文件)。 */
  readonly droppedPages: readonly DroppedNavPage[];
}

export function projectChannel(repo: Repo, channel: string): Projection {
  const units = repo.units.filter((unit) => repo.contract.admits(channel, unit.item.stage));
  const index = new Map<string, Unit>();
  for (const unit of units) {
    const key = unitKey(unit.item.type, unit.item.id);
    if (repo.index.get(key) === unit) index.set(key, unit);
  }

  const droppedPages: DroppedNavPage[] = [];
  if (repo.navigation === undefined) return { channel, units, index, droppedPages };

  // 只滤除「指向不在该频道的 Git 单元」的条目;指向同步类型的条目不参与频道过滤。因此变空的分组一并去掉。
  const groups = repo.navigation.groups.flatMap((group, groupIndex) => {
    const pages = group.pages.filter((ref, pageIndex) => {
      const target = parseGlobalRef(ref);
      if (target === undefined || !isGitType(target.type) || index.has(unitKey(target.type, target.key))) return true;
      droppedPages.push({ group: groupIndex, page: pageIndex, ref });
      return false;
    });
    if (pages.length === 0 && group.pages.length > 0) return [];
    return [{ ...group, pages }];
  });
  return { channel, units, index, navigation: { ...repo.navigation, groups }, droppedPages };
}
