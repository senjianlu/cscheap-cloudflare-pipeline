#!/usr/bin/env bash
# 远端检查:对一个**测试用**的 D1 库与 R2 桶,经真实的 Cloudflare 接口跑一遍迁移、发布、回滚,并逐步断言。
# exit 0 = 全部断言成立。只操作环境变量指定的那个库与桶;结束时删掉本次写入的测试数据(表保留)。
#
# 所需环境变量(都只从环境读取,不接受参数,不打印):
#   CLOUDFLARE_ACCOUNT_ID   账户标识
#   CLOUDFLARE_API_TOKEN    令牌(需要该库的编辑权限与该桶的读写权限)
#   REMOTE_CHECK_DATABASE   测试库的名字或标识;原样传给命令行的 --database(库名由命令行自己解析)
#   REMOTE_CHECK_BUCKET     测试桶的名字
#
# 样本 = 合法样本仓 + 两个 slug 为两段式的 docs.page(正文与信封里引用 api.operation)。
# 输出里不出现令牌、账户或库的标识、库名与桶名:全部输出经过一道替换。
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

for name in CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN REMOTE_CHECK_DATABASE REMOTE_CHECK_BUCKET; do
  if [ -z "${!name:-}" ]; then
    echo "缺少环境变量:$name"
    exit 2
  fi
done

tmp="$(mktemp -d)"

# ---- 辅助程序:查询、读写对象、断言(令牌只在进程内使用) ----
cat > "$tmp/api.mjs" <<'JS'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, REMOTE_CHECK_BUCKET: bucket } = process.env;
const database = process.env.REMOTE_CHECK_DATABASE_ID;
const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const headers = { Authorization: `Bearer ${token}` };

async function call(method, path, body, contentType) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: contentType ? { ...headers, 'Content-Type': contentType } : headers,
        body,
      });
      if (response.status < 500 && response.status !== 429) return response;
      if (attempt >= 4) return response;
    } catch (error) {
      if (attempt >= 4) throw new Error('网络错误');
    }
    await new Promise((done) => setTimeout(done, 1000 * (attempt + 1)));
  }
}

async function query(sql, params = []) {
  const response = await call('POST', `/d1/database/${database}/query`, JSON.stringify({ sql, params }), 'application/json');
  const data = await response.json();
  if (!response.ok || data.success !== true) {
    throw new Error(`查询失败(HTTP ${response.status}):${(data.errors ?? []).map((e) => e.message).join(';')}`);
  }
  return data.result[0];
}

const objectPath = (key) => `/r2/buckets/${bucket}/objects/${key.split('/').map(encodeURIComponent).join('/')}`;

async function getObject(key) {
  const response = await call('GET', objectPath(key));
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`读对象失败(HTTP ${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

function fail(message) {
  console.log(`断言不成立:${message}`);
  process.exit(1);
}
function check(name, ok) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) fail(name);
}

const manifestOf = (dir) => JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
const rowsOf = (dir, table) =>
  readFileSync(join(dir, 'rows', `${table}.ndjson`), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
const manifestKey = (manifest) => `${manifest.source}/releases/${manifest.releaseId}/manifest.json`;
const TABLES = ['entries', 'entry_locales', 'entry_tags', 'links', 'redirects', 'release_assets', 'taxonomy_terms', 'nav'];

async function pointer(source, channel) {
  const result = await query(
    'SELECT current_release, previous_release FROM channel_pointers WHERE source = ?1 AND channel = ?2',
    [source, channel],
  );
  return result.results[0];
}

const commands = {
  // 辅助程序自己的查询要用库标识:把库名解析成库标识(已是标识则原样返回)。命令行不用它——命令行收到的是
  // REMOTE_CHECK_DATABASE 的原值,自己解析库名。只把标识写到标准输出,由调用方接住,不进日志。
  async 'resolve-database'(nameOrId) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nameOrId)) {
      process.stdout.write(nameOrId);
      return;
    }
    const response = await call('GET', `/d1/database?name=${encodeURIComponent(nameOrId)}&per_page=100`);
    const data = await response.json();
    if (!response.ok || data.success !== true) throw new Error(`列出数据库失败(HTTP ${response.status})`);
    const found = data.result.filter((entry) => entry.name === nameOrId);
    if (found.length !== 1) throw new Error('没有找到唯一的同名测试库');
    process.stdout.write(found[0].uuid);
  },

  // 契约的十一张表都已建出。
  async 'check-tables'() {
    const result = await query("SELECT name FROM sqlite_master WHERE type = 'table'");
    const names = new Set(result.results.map((row) => row.name));
    for (const table of ['releases', 'channel_pointers', 'objects', ...TABLES, 'pipeline_migrations']) {
      check(`表 ${table} 存在`, names.has(table));
    }
    const applied = await query('SELECT name FROM pipeline_migrations ORDER BY name');
    check('迁移记录含 0001_init.sql', applied.results.some((row) => row.name === '0001_init.sql'));
  },

  // 指针的两列符合预期(previous 传 null 表示应为空)。
  async 'check-pointer'(dir, previousDir) {
    const manifest = manifestOf(dir);
    const row = await pointer(manifest.source, manifest.channel);
    check('指针指向预期的版本', row?.current_release === manifest.releaseId);
    const previous = previousDir === 'null' ? null : manifestOf(previousDir).releaseId;
    check(`previous_release ${previous === null ? '为空' : '是预期的上一个版本'}`, row?.previous_release === previous);
  },

  // 按指针读回:各表行数、一页的元数据与正文对象、一个资源、清单,都与版本包一致。
  async 'check-readback'(dir) {
    const manifest = manifestOf(dir);
    const row = await pointer(manifest.source, manifest.channel);
    const releaseId = row?.current_release;
    check('指针指向该版本', releaseId === manifest.releaseId);

    const release = (await query('SELECT status, assets_verified, expected, site FROM releases WHERE release_id = ?1', [releaseId])).results[0];
    check('版本行为 ready 且资源已核对', release?.status === 'ready' && release?.assets_verified === 1);
    check('版本行的 expected 与清单一致', isDeepStrictEqual(JSON.parse(release.expected), manifest.expected));
    for (const table of TABLES) {
      const counted = (await query(`SELECT COUNT(*) AS n FROM ${table} WHERE release_id = ?1`, [releaseId])).results[0];
      check(`${table} 行数 = ${manifest.expected[table]}`, counted.n === manifest.expected[table]);
    }

    const entry = rowsOf(dir, 'entries').find((item) => item.type === 'blog.post' && item.id === 'hello-world');
    const locale = rowsOf(dir, 'entry_locales').find(
      (item) => item.type === 'blog.post' && item.id === 'hello-world' && item.locale === 'en',
    );
    const page = (
      await query(
        `SELECT e.slug, e.published_at, e.meta, e.data, l.title, l.description, l.object_sha256, o.size, o.body
         FROM entries AS e
         JOIN entry_locales AS l USING (release_id, type, id)
         JOIN objects AS o ON o.sha256 = l.object_sha256
         WHERE e.release_id = ?1 AND e.type = ?2 AND e.slug = ?3 AND l.locale = ?4`,
        [releaseId, 'blog.post', 'hello-world', 'en'],
      )
    ).results[0];
    check('按指针读到该页', page !== undefined);
    const body = readFileSync(join(dir, 'objects', `${locale.object_sha256}.json`), 'utf8');
    check('元数据与版本包一致', page.slug === entry.slug && page.published_at === entry.published_at && page.title === locale.title && page.description === locale.description);
    check('meta 与 data 与版本包一致', isDeepStrictEqual(JSON.parse(page.meta), entry.meta) && isDeepStrictEqual(JSON.parse(page.data), entry.data));
    check('正文对象与版本包逐字节一致', page.object_sha256 === locale.object_sha256 && page.body === body && page.size === Buffer.byteLength(body));

    const asset = (await query('SELECT sha256, name, size FROM release_assets WHERE release_id = ?1 ORDER BY name LIMIT 1', [releaseId])).results[0];
    const key = `assets/${asset.sha256}/${asset.name}`;
    const stored = await getObject(key);
    check('资源在桶里,且与版本包逐字节一致', stored !== undefined && stored.equals(readFileSync(join(dir, ...key.split('/')))));
    const storedManifest = await getObject(manifestKey(manifest));
    check('清单在桶里,且与 release.json 一致', storedManifest !== undefined && storedManifest.equals(readFileSync(join(dir, 'release.json'))));
  },

  // 多段 slug 的 docs.page:按 (类型, slug) 读回;api.operation 的引用边与正文里原样保留的 ref: 链接。
  async 'check-docs'(dir) {
    const manifest = manifestOf(dir);
    const releaseId = (await pointer(manifest.source, manifest.channel))?.current_release;
    check('指针指向该版本', releaseId === manifest.releaseId);
    const entry = rowsOf(dir, 'entries').find((item) => item.type === 'docs.page' && item.id === 'api-authentication');
    const row = (
      await query('SELECT id, slug FROM entries WHERE release_id = ?1 AND type = ?2 AND slug = ?3', [releaseId, 'docs.page', 'api/authentication'])
    ).results[0];
    check('按 (类型, 多段 slug) 读到该页,slug 与版本包一致', row?.id === 'api-authentication' && row.slug === entry?.slug && entry?.slug === 'api/authentication');
    const links = (
      await query("SELECT source_locale, rel, target_key FROM links WHERE release_id = ?1 AND target_type = 'api.operation' ORDER BY rel", [releaseId])
    ).results;
    check('api.operation 的引用边(正文一条、信封一条)已写入', links.length === 2 && links.every((link) => link.target_key === 'listMarkets'));
    const page = (
      await query(
        `SELECT o.body FROM entry_locales AS l JOIN objects AS o ON o.sha256 = l.object_sha256
         WHERE l.release_id = ?1 AND l.type = ?2 AND l.id = ?3 AND l.locale = ?4`,
        [releaseId, 'docs.page', 'api-authentication', 'en'],
      )
    ).results[0];
    check(
      '正文里 api.operation 的链接原样保留为 ref:,站内链接解析为站内路径',
      page !== undefined && page.body.includes('"href":"ref:api.operation:listMarkets"') && page.body.includes('"href":"/en/docs/api/errors"'),
    );
  },

  // 版本存在且为 ready。
  async 'check-ready'(dir) {
    const manifest = manifestOf(dir);
    const release = (await query('SELECT status FROM releases WHERE release_id = ?1', [manifest.releaseId])).results[0];
    check('版本行为 ready', release?.status === 'ready');
  },

  // 删掉给定版本包写入的全部测试数据:指针、各表行、版本行、正文对象、桶里的资源与清单。表保留。
  async cleanup(...dirs) {
    const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'")).results.map((row) => row.name));
    let objects = 0;
    for (const dir of dirs) {
      let manifest;
      try {
        manifest = manifestOf(dir);
      } catch {
        continue; // 这个版本包还没构建出来
      }
      if (tables.has('channel_pointers')) {
        await query('DELETE FROM channel_pointers WHERE source = ?1 AND channel = ?2', [manifest.source, manifest.channel]);
        for (const table of TABLES) await query(`DELETE FROM ${table} WHERE release_id = ?1`, [manifest.releaseId]);
        await query('DELETE FROM releases WHERE release_id = ?1', [manifest.releaseId]);
        const digests = manifest.files.filter((file) => file.path.startsWith('objects/')).map((file) => file.path.slice(8, -5));
        await query('DELETE FROM objects WHERE sha256 IN (SELECT value FROM json_each(?1))', [JSON.stringify(digests)]);
      }
      const keys = [...manifest.files.filter((file) => file.path.startsWith('assets/')).map((file) => file.path), manifestKey(manifest)];
      for (const key of keys) {
        const response = await call('DELETE', objectPath(key));
        if (response.ok) objects += 1;
        await response.arrayBuffer();
      }
    }
    console.log(`已清理:${dirs.length} 个版本的行与指针;对桶里 ${objects} 个键发了删除请求`);
  },

  // 清理之后:这两个版本在库里与桶里都没有残留。
  async 'check-clean'(...dirs) {
    for (const dir of dirs) {
      const manifest = manifestOf(dir);
      const release = (await query('SELECT COUNT(*) AS n FROM releases WHERE release_id = ?1', [manifest.releaseId])).results[0];
      const entries = (await query('SELECT COUNT(*) AS n FROM entries WHERE release_id = ?1', [manifest.releaseId])).results[0];
      check('版本行与条目已删除', release.n === 0 && entries.n === 0);
      check('指针已删除', (await pointer(manifest.source, manifest.channel)) === undefined);
      check('清单已从桶里删除', (await getObject(manifestKey(manifest))) === undefined);
    }
  },
};

const [command, ...args] = process.argv.slice(2);
try {
  await commands[command](...args);
} catch (error) {
  console.log(`失败:${error instanceof Error ? error.message : '未知错误'}`);
  process.exit(1);
}
JS

api() { node "$tmp/api.mjs" "$@"; }
cli() { node "$root/cli.ts" "$@"; }

# 全部输出经过替换:令牌、账户标识、库标识、库名与桶名都不落到输出里。
mask() {
  node -e '
    const secrets = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "REMOTE_CHECK_DATABASE_ID", "REMOTE_CHECK_DATABASE", "REMOTE_CHECK_BUCKET"]
      .map((name) => process.env[name])
      .filter((value) => typeof value === "string" && value !== "");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      for (const secret of secrets) line = line.split(secret).join("<已隐去>");
      console.log(line);
    });
  '
}

started="$(date +%s)"
step() {
  echo
  echo "== $1(已用 $(($(date +%s) - started)) 秒) =="
}

# 在合法样本仓的副本里加两个多段 slug 的 docs.page,并引用 api.operation。
add_docs() {
  local repo="$1" dir
  for page in authentication errors; do
    dir="$repo/content/docs/api/$page"
    mkdir -p "$dir"
    cat > "$dir/item.json" <<JSON
{
  "schemaVersion": 1,
  "type": "docs.page",
  "id": "api-$page",
  "slug": "api/$page",
  "stage": "published",
  "workflow": [
    { "stage": "draft", "by": "author", "at": "2026-01-01T00:00:00Z" },
    { "stage": "published", "by": "editor", "at": "2026-01-03T00:00:00Z" }
  ],
  "refs": [{ "rel": "related", "target": "docs.page:quick-start" }],
  "data": { "kind": "reference" }
}
JSON
  done
  node -e '
    const file = process.argv[1];
    const item = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
    item.refs.push({ rel: "related", target: "api.operation:listMarkets" });
    require("node:fs").writeFileSync(file, JSON.stringify(item, null, 2) + "\n");
  ' "$repo/content/docs/api/authentication/item.json"
  cat > "$repo/content/docs/api/authentication/en.mdx" <<'MDX'
---
title: "Authentication"
description: "How requests are authenticated."
---

## Tokens

Call [List markets](ref:api.operation:listMarkets) first, then read [errors](ref:docs.page:api-errors).
MDX
  cat > "$repo/content/docs/api/errors/en.mdx" <<'MDX'
---
title: "Errors"
description: "Error codes."
---

## Codes

Read [authentication](ref:docs.page:api-authentication) first.
MDX
}

run_checks() {
  local a="$tmp/bundle-a" b="$tmp/bundle-b" repo_a="$tmp/repo-a" repo_b="$tmp/repo-b"
  local commit_a=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa commit_b=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

  step "0. 构建样本版本包 A(含多段 slug 的 docs.page 与 api.operation 引用),与改过内容的 B"
  cp -r "$root/test/fixtures/repos/valid" "$repo_a"
  add_docs "$repo_a"
  cli validate "$repo_a"
  cli build "$repo_a" --channel production --commit "$commit_a" --out "$a"
  cp -r "$repo_a" "$repo_b"
  sed -i 's/Intro paragraph/Revised intro paragraph/' "$repo_b/content/blog/hello-world/en.mdx"
  cli build "$repo_b" --channel production --commit "$commit_b" --out "$b"
  test "$(node -p "require('$a/release.json').releaseId")" != "$(node -p "require('$b/release.json').releaseId")"

  step "1. 清掉上一次运行可能留下的测试数据"
  api cleanup "$a" "$b"

  # 以下命令行一律收到 REMOTE_CHECK_DATABASE 的原值(库名时由命令行经接口解析)。
  step "2. migrate(运行两次:第二次不应用任何迁移)"
  cli migrate --database "$REMOTE_CHECK_DATABASE"
  cli migrate --database "$REMOTE_CHECK_DATABASE" | tee "$tmp/migrate-2.log"
  grep -q '新应用 0 个' "$tmp/migrate-2.log"
  api check-tables

  step "3. 发布 A"
  cli publish "$a" --database "$REMOTE_CHECK_DATABASE" --bucket "$REMOTE_CHECK_BUCKET"

  step "4. 按指针读回并比对"
  api check-pointer "$a" null
  api check-readback "$a"
  api check-docs "$a"

  step "5. 发布改过内容的 B"
  cli publish "$b" --database "$REMOTE_CHECK_DATABASE" --bucket "$REMOTE_CHECK_BUCKET"
  api check-pointer "$b" "$a"
  api check-readback "$b"
  api check-docs "$b"

  step "6. rollback(不带 --to):指针指回 A"
  cli rollback --database "$REMOTE_CHECK_DATABASE" --source example --channel production
  api check-pointer "$a" "$b"
  api check-ready "$b"

  step "7. 重复发布 B:指针再次指向 B,上一个版本是 A"
  cli publish "$b" --database "$REMOTE_CHECK_DATABASE" --bucket "$REMOTE_CHECK_BUCKET"
  api check-pointer "$b" "$a"

  step "8. 再发布一次 B:幂等,指针不变"
  cli publish "$b" --database "$REMOTE_CHECK_DATABASE" --bucket "$REMOTE_CHECK_BUCKET" | tee "$tmp/publish-again.log"
  grep -q '已是当前版本' "$tmp/publish-again.log"
  api check-pointer "$b" "$a"

  step "9. 清掉测试数据"
  api cleanup "$a" "$b"
  api check-clean "$a" "$b"

  echo
  echo "通过:全部断言成立(共 $(($(date +%s) - started)) 秒)"
}

main() {
  # 辅助程序的查询用:库名 → 库标识(只留在环境变量里,不传给命令行)。
  if ! REMOTE_CHECK_DATABASE_ID="$(api resolve-database "$REMOTE_CHECK_DATABASE")" || [ -z "$REMOTE_CHECK_DATABASE_ID" ]; then
    echo "未通过:无法把测试库的名字解析成标识(检查库名与令牌权限)"
    return 1
  fi
  export REMOTE_CHECK_DATABASE_ID
  # set -e 在 `||` 左侧的函数里不生效,所以另起一个 bash -e 的子进程来跑,保证任一步失败就停。
  status=0
  bash -euo pipefail -c run_checks || status=$?
  if [ "$status" -ne 0 ]; then
    echo
    echo "未通过:清理本次写入的测试数据后退出"
    api cleanup "$tmp/bundle-a" "$tmp/bundle-b" || true
  fi
  return "$status"
}

export -f api cli step add_docs run_checks
export tmp root started
set +e
main 2>&1 | mask
code=${PIPESTATUS[0]}
rm -rf "$tmp"
exit "$code"
