// 把构建好的版本包写到磁盘。调用方保证输出目录不存在或为空;清单 release.json 最后写。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUNDLE_MANIFEST_FILE, serializeBundleManifest } from '../contract/index.ts';
import type { BuiltBundle } from './build.ts';

export function writeBundle(outDir: string, bundle: BuiltBundle): void {
  mkdirSync(outDir, { recursive: true });
  for (const [path, bytes] of bundle.files) {
    const target = join(outDir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  writeFileSync(join(outDir, BUNDLE_MANIFEST_FILE), serializeBundleManifest(bundle.manifest));
}
