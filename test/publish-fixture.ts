// 发布测试用的版本包:由合法样本仓构建的 A,以及改过一处正文的 B(同来源同频道,releaseId 不同)。
import type { BundleManifest } from '../contract/index.ts';
import { VALID_REPO, build, readManifest, variant } from './repo-fixture.ts';

export interface BuiltSample {
  readonly dir: string;
  readonly manifest: BundleManifest;
}

async function built(scenario: string, repoDir: string): Promise<BuiltSample> {
  const result = await build(scenario, repoDir);
  if (result.code !== 0) throw new Error(`样本仓构建失败:${result.stdout}`);
  return { dir: result.out, manifest: readManifest(result.out) };
}

/** 合法样本仓 → 版本包 A(含资源、空正文条目、导航)。 */
export function buildA(): Promise<BuiltSample> {
  return built('合法仓 → 版本包 A', VALID_REPO);
}

/** 改一处正文 → 版本包 B。 */
export function buildB(): Promise<BuiltSample> {
  const repo = variant((edit) =>
    edit.replace('content/blog/hello-world/en.mdx', 'Intro paragraph', 'Revised intro paragraph'),
  );
  return built('改过正文的仓 → 版本包 B', repo.dir);
}
