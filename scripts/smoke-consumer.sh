#!/usr/bin/env bash
# 消费侧冒烟(TC-16 的断言脚本)。exit 0 = 全部断言成立。
#
# 把本仓打成包,装进临时目录里的独立 TypeScript 项目(离线,只用本机 pnpm 仓库里已有的依赖)。该项目:
#   - 经包根导入契约的类型与 schema,执行类型检查,并运行一段解析合法 / 非法 item.json 的脚本;
#   - 用安装得到的命令行对一个小样本仓运行 validate 与 build,再用包根导出的核对函数核对产出的版本包。
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "== 1. 构建 =="
pnpm run build
test -f dist/contract/index.js
test -f dist/contract/index.d.ts
test -f dist/cli.js

echo "== 2. 打包 =="
mkdir -p "$tmp/pack"
pnpm pack --pack-destination "$tmp/pack" > "$tmp/pack.log" 2>&1 || { cat "$tmp/pack.log"; exit 1; }
tarball="$(find "$tmp/pack" -name '*.tgz' | head -n 1)"
test -n "$tarball"
echo "包:$(basename "$tarball")"
echo "包内文件(不含测试与脚本):"
tar -tzf "$tarball" | sort | sed 's/^/  /'
if tar -tzf "$tarball" | grep -Eq '^package/(test|scripts|\.ai|node_modules|contract|validate|compile|bundle|publish)/|^package/[^/]+\.ts$'; then
  echo "包里混入了不该分发的目录"
  exit 1
fi

name="$(node -p "require('./package.json').name")"
bin="$(node -p "Object.keys(require('./package.json').bin)[0]")"
sample="$root/test/fixtures/repos/valid"
manager="$(node -p "require('./package.json').packageManager")"
typescript="$(node -p "require('./package.json').devDependencies.typescript")"

echo "== 3. 独立项目:离线安装 =="
consumer="$tmp/consumer"
mkdir -p "$consumer"
cat > "$consumer/package.json" <<JSON
{
  "name": "contract-consumer-smoke",
  "packageManager": "$manager",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "dependencies": { "$name": "file:$tarball" },
  "devDependencies": { "typescript": "$typescript" }
}
JSON
cat > "$consumer/tsconfig.json" <<'JSON'
{
  "compilerOptions": {
    "target": "es2022",
    "lib": ["es2023", "dom"],
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "types": [],
    "skipLibCheck": false,
    "noEmit": true
  },
  "files": ["main.ts"]
}
JSON
cat > "$consumer/main.ts" <<TS
// 独立项目:只经包根导入。
import {
  CONTRACT_VERSION,
  type BodyNode,
  type EntryRow,
  type Item,
  type ItemOf,
  type PageObject,
  type SiteConfig,
  Root,
  SiteConfig as SiteConfigSchema,
  TABLES,
  assetKey,
  createContract,
} from '$name';

const site: SiteConfig = SiteConfigSchema.parse({
  source: 'example',
  locales: ['en', 'fr'],
  defaultLocale: 'en',
  channels: { production: ['published'] },
  actors: ['author'],
  types: { 'blog.post': { urlPattern: '/{locale}/blog/{slug}' } },
});
const contract = createContract(site);

const valid = {
  schemaVersion: 1,
  type: 'blog.post',
  id: 'sample',
  slug: 'sample',
  stage: 'published',
  workflow: [{ stage: 'published', by: 'author', at: '2026-01-01T00:00:00Z' }],
  authors: ['alice'],
  seo: { ogImage: 'og.png' },
  data: {},
};
const { authors: _authors, ...invalid } = valid;

// ---- 类型层面的断言(由 tsc 判定) ----
const item: Item = contract.item.parse(valid);
const post: ItemOf<'blog.post'> = contract.itemOf('blog.post').parse(valid);
const requiredAuthors: string[] = post.authors;
const requiredOgImage: string = post.seo.ogImage;
const version: 1 = CONTRACT_VERSION;
const node: BodyNode = { type: 'text', value: 'x' };
const columns: readonly string[] = TABLES.entries.columns;
const row: Pick<EntryRow, 'slug' | 'noindex'> = { slug: 'sample', noindex: 0 };
const page: Pick<PageObject, 'locale'> = { locale: 'en' };
// 导出的不是 any:下面三行若不报类型错误,tsc 会因「未使用的 @ts-expect-error」而失败。
// @ts-expect-error 契约版本是数字字面量,不能赋给字符串
const wrongVersion: string = CONTRACT_VERSION;
// @ts-expect-error 未登记的节点类型
const wrongNode: BodyNode = { type: 'raw', value: '<b>x</b>' };
// @ts-expect-error blog.post 的 authors 是必填,不是可选
const wrongAuthors: undefined = post.authors;

// ---- 运行时断言 ----
const failures: string[] = [];
const check = (name: string, ok: boolean): void => {
  console.log(\`\${ok ? 'ok  ' : 'FAIL'} \${name}\`);
  if (!ok) failures.push(name);
};

check('合法 item.json 通过', contract.item.safeParse(valid).success);
const rejected = contract.item.safeParse(invalid);
check('非法 item.json(缺 authors)被拒', !rejected.success);
check(
  '错误指向 authors',
  !rejected.success && rejected.error.issues.some((issue) => issue.path.join('.') === 'authors'),
);
check('未启用的类型被拒', !contract.item.safeParse({ ...valid, type: 'docs.page', data: { kind: 'tutorial' } }).success);
check('AST 白名单生效', !Root.safeParse({ type: 'root', children: [{ type: 'raw', value: 'x' }] }).success);
check('R2 路径函数可用', assetKey('a'.repeat(64), 'logo.png') === \`assets/\${'a'.repeat(64)}/logo.png\`);
check('导入的值与类型一致', version === 1 && item.type === 'blog.post' && requiredAuthors[0] === 'alice');
check('表常量可用', columns.includes('published_at') && row.noindex === 0 && page.locale === 'en');
void [requiredOgImage, node, wrongVersion, wrongNode, wrongAuthors, _authors];

if (failures.length > 0) throw new Error(\`\${failures.length} 条断言不成立\`);
console.log('运行时断言全部成立');
TS

# 把传递依赖钉到本仓锁文件解析出的版本:独立项目没有锁文件,不钉的话会去解析「最新版本」,
# 而上游一旦发了新版(本机仓库里没有),离线安装就会失败。同名多版本的包不钉,交给解析器。
pnpm ls --prod --depth=Infinity --json > "$tmp/tree.json"
node -e '
const tree = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[0];
const versions = new Map();
const walk = (deps) => {
  for (const [name, dep] of Object.entries(deps ?? {})) {
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(dep.version);
    walk(dep.dependencies);
  }
};
walk(tree.dependencies);
const lines = [...versions]
  .filter(([, set]) => set.size === 1)
  .sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([name, set]) => `  ${JSON.stringify(name)}: ${JSON.stringify([...set][0])}`);
console.log(["overrides:", ...lines].join("\n"));
' "$tmp/tree.json" > "$consumer/pnpm-workspace.yaml"
echo "已钉住 $(($(wc -l < "$consumer/pnpm-workspace.yaml") - 1)) 个传递依赖的版本"

# --offline:不访问网络;依赖只能来自本机 pnpm 仓库(本仓安装时已下载)。
(cd "$consumer" && pnpm install --offline --no-frozen-lockfile > "$tmp/install.log" 2>&1) || {
  cat "$tmp/install.log"
  echo "离线安装失败"
  exit 1
}
echo "已离线安装:$(cd "$consumer" && ls node_modules | tr '\n' ' ')"
test -f "$consumer/node_modules/$name/dist/contract/index.d.ts"
test ! -e "$consumer/node_modules/$name/contract"
test ! -e "$consumer/node_modules/$name/cli.ts"
test -x "$consumer/node_modules/.bin/$bin"

echo "== 4. 类型检查(skipLibCheck = false) =="
(cd "$consumer" && ./node_modules/.bin/tsc -p tsconfig.json)
echo "类型检查通过"

echo "== 5. 运行 =="
(cd "$consumer" && node main.ts)

echo "== 6. 安装得到的命令行:validate =="
set +e
(cd "$consumer" && "./node_modules/.bin/$bin" validate "$sample")
code=$?
set -e
echo "validate 退出码:$code"
test "$code" -eq 0

echo "== 7. 安装得到的命令行:build =="
out="$tmp/bundle"
set +e
(cd "$consumer" && "./node_modules/.bin/$bin" build "$sample" --channel production \
  --commit 0123456789abcdef0123456789abcdef01234567 --out "$out")
code=$?
set -e
echo "build 退出码:$code"
test "$code" -eq 0
test -f "$out/release.json"

echo "== 8. 用包根导出的核对函数核对版本包 =="
cat > "$consumer/verify.mjs" <<JS
// 文件系统访问只在这里;读包与核对的逻辑全部来自包根导出的契约。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { verifyBundle } from '$name';

const dir = process.argv[2];
const list = (base = '') =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((entry) => {
    const path = base === '' ? entry.name : base + '/' + entry.name;
    return entry.isDirectory() ? list(path) : [path];
  });
const result = await verifyBundle({
  list: async () => list(),
  read: async (path) => new Uint8Array(readFileSync(join(dir, ...path.split('/')))),
});
if (!result.ok) {
  console.log(result.problems.join('\\n'));
  throw new Error('版本包未通过核对');
}
const { releaseId, channel, expected } = result.manifest;
console.log('版本包通过核对:releaseId = ' + releaseId + ',频道 = ' + channel + ',条目 = ' + expected.entries);
if (expected.entries === 0) throw new Error('样本仓应当有条目进入频道');
JS
(cd "$consumer" && node verify.mjs "$out")

echo "通过:全部断言成立"
