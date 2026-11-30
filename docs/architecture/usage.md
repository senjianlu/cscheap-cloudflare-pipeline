# 接入方式

> **状态**:校验与编译的命令行(`validate`、`build`)、发布的命令行(`migrate`、`publish`、`rollback`)与可复用
> GitHub 工作流都已实现。首个使用方已按 tag 接入;版本变化与升级时要注意的行为变化见 `CHANGELOG.md`。

## 引用契约

契约以 git 依赖的方式引用,钉到某个 tag 或提交;内容仓与渲染端钉**同一个**版本。包只有一个对外入口(包根),
导出 Zod schema、TypeScript 类型、表与路径常量。安装时由 `prepare` 脚本完成构建(ESM + 类型声明),不发布 npm 包。

```jsonc
// package.json(片段)。<仓库地址> 与 <tag> 由使用方填写。
{
  "dependencies": {
    "<本仓的包名>": "git+<仓库地址>#<tag>"
  }
}
```

```ts
import { createContract, type Item, type PageObject } from '<本仓的包名>';

const contract = createContract(siteJson); // siteJson 是解析后的 site.json
const item: Item = contract.item.parse(itemJson);
```

要求:Node 22.18 及以上;ESM。`contract/` 不依赖 Node 专有模块,可在渲染端的运行时里直接使用。

## 运行命令行

同一个包带一个命令行 `content-pipeline`(安装后在 `node_modules/.bin/` 下):

```bash
# 只校验(供内容仓的 PR 检查使用);--json 输出同一份问题清单;--strict:有过期译文时也失败
content-pipeline validate . [--json] [--strict]

# 校验通过后按频道编译,写出版本包;输出目录必须不存在或为空
content-pipeline build . --channel production --commit <40 位提交号> --out <输出目录>
```

退出码:0 = 成功,1 = 有校验或编译错误(`build` 不写任何输出;`validate --strict` 遇到过期译文也是 1),
2 = 用法或环境错误。`validate` 会在内存里把每个频道完整构建一次,所以 svg 的禁用内容、读不出宽高的位图、超过体积上限的
页对象在 PR 上就能发现。校验规则、编译规则与版本包的内容见 [pipeline.md](pipeline.md)。这两个命令都只读内容仓,
不访问网络,不需要任何凭据。

发布侧的三个命令经 Cloudflare REST API 访问目标库与目标桶:

```bash
# 把尚未应用的迁移应用到目标库(重复运行无副作用;每次发布之前运行)
content-pipeline migrate --database <D1 库标识或库名>

# 把版本包写入 D1 / R2,核对后置为就绪并切换频道指针;--no-activate 只写到就绪
content-pipeline publish <版本包目录> --database <D1 库标识或库名> --bucket <R2 桶名> [--no-activate]

# 把指针指向目标版本;不给 --to 时取指针的上一个版本。只改指针,不删数据
content-pipeline rollback --database <D1 库标识或库名> --source <来源> --channel <频道> [--to <releaseId>]
```

- 目标由参数给出,不写进版本包;同一个版本包可以发布到不同的库与桶。
- `--database` 形如 UUID 时按库标识使用;否则按库名经接口查出唯一的同名库,找不到或有重名时以 2 退出(不发任何写请求)。
  传库名时令牌还要能列出账户下的 D1 库(D1 的编辑权限已包含)。
- 账户标识与令牌只从环境变量 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` 读取,不接受命令行参数,不写日志。
  令牌需要目标库的编辑权限与目标桶的读写权限。缺环境变量时以 2 退出。
- 退出码:0 = 成功;1 = 发布被拒或失败(含激活冲突),标准错误里有原因码与停在哪一步;2 = 用法或环境错误。
- `publish` 中断或失败后,**原样重跑同一条命令**即可继续;同一个版本包重复发布结果相同。
  步骤、原因码、重试与并发的规则见 [publishing.md](publishing.md)。

## 可复用工作流

内容仓不必自己安装命令行:调用本仓的 `.github/workflows/publish.yml` 即可完成「校验 → 迁移 → 逐频道构建并发布」。

```yaml
# 内容仓的 .github/workflows/publish.yml(片段)。尖括号里的值由使用方填写。
on:
  push:
    branches: [main]

jobs:
  publish:
    uses: <本仓的 owner/仓库名>/.github/workflows/publish.yml@<tag>
    with:
      pipeline-ref: <tag>            # 必须与上一行 @ 后面的引用一致
      channels: preview production
      database: <D1 库标识或库名>
      bucket: <R2 桶名>
    secrets:
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

| 输入 | 必填 | 说明 |
|---|---|---|
| `pipeline-ref` | 是 | 本仓的 tag 或提交号。可复用工作流在运行时拿不到自己被引用的版本,所以由调用方显式传入;**必须与 `uses:` 里 `@` 后面写的引用一致**,这样工作流文件与它检出并执行的代码才是同一个版本 |
| `channels` | 是 | 要发布的频道,空格分隔;须是 `site.json` 的 `channels` 里的名字 |
| `database` | 是 | 目标 D1 库的标识或库名(规则同命令行的 `--database`) |
| `bucket` | 是 | 目标 R2 桶的名字 |
| `content-path` | 否 | 内容根目录(`site.json` 所在目录)在内容仓里的路径;默认仓根 |
| `activate` | 否 | 发布后是否切换频道指针;默认 `true`,`false` 只写到就绪 |
| `strict` | 否 | 校验时带 `--strict`:有过期译文(改了主稿而没改译文)即失败、不发布任何频道;默认 `true`。设为 `false` 时过期译文只作警告,该语言照旧不发布(0.1.0 的行为)。导航条目因目标不在某个频道而被滤除的警告不受它影响 |

| 密钥 | 说明 |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户标识 |
| `CLOUDFLARE_API_TOKEN` | API 令牌;需要目标库的编辑权限与目标桶的读写权限。建议为内容仓的 CI 单独建一个权限收窄的令牌 |

行为:

- 工作流检出内容仓与本仓(`pipeline-ref`),按**本仓的锁文件**安装依赖并构建,再运行命令行;不经 git 依赖安装,
  所以依赖版本与本仓 CI 一致。版本包的提交号取触发工作流的那次提交。
- `validate` 失败时不发布任何频道。某个频道构建或发布失败不影响其余频道,但整个任务以失败结束。
- 对同一个 `database` 设了并发组:同一目标的发布排队执行,不取消正在运行的那次。并发组按输入的原值区分,
  同一个库请固定用库名或固定用库标识。
- 任务失败后重新运行即可:已完成的写入只会被确认一遍。

## 内容仓的文件

| 文件 | 说明 | JSON Schema |
|---|---|---|
| `site.json` | 使用方配置,见下 | `schemas/site.schema.json` |
| `content/…/<单元目录>/item.json` | 信封 + 类型专属数据 | `schemas/<类型>.schema.json` |
| `content/…/<单元目录>/<locale>.mdx` | 各语言正文;frontmatter 见契约 §1.3 | `schemas/frontmatter.schema.json` |
| `content/…/<单元目录>/` 下的其他文件 | 该单元的资源,用 `./x` 或 `x` 引用 | — |
| `assets/` | 仓级资源,用 `/assets/x` 引用 | — |
| `taxonomy/<vocabulary>.json` | 受控词表(`authors` / `categories` / `tags`) | `schemas/taxonomy.schema.json` |
| `redirects.json` | 重定向 | `schemas/redirects.schema.json` |
| `navigation.json` | 导航(可选) | `schemas/navigation.schema.json` |

`content/` 下**含有 `item.json` 的目录就是一个单元**;单元目录的层级与命名不限,与 `slug` 没有对应关系
(页面路径只由 `urlPattern` 与信封的 `slug` / `id` 决定)。仓内不得有符号链接。完整的目录约定见 [pipeline.md](pipeline.md)。

[`templates/`](../../templates/) 下有一份示例 `site.json`,以及每个 Git 类型的一个脚手架单元,占位值可直接通过契约校验
(模板里的作者、分类、标签是占位键,使用时须在词表里登记);`blog.post` 的模板带一张占位分享图;
正文由描述文件生成的类型(`docs.api`)的模板只有 `item.json`。

JSON Schema 只覆盖结构;取值集合来自 `site.json` 的规则与跨字段规则只在 Zod 侧校验,清单见
[contract.md §7](contract.md)。

## `site.json`

字段与规则见 [contract.md §0](contract.md)。示例(域名与语言均为示例值):

```json
{
  "source": "example",
  "locales": ["en", "fr"],
  "defaultLocale": "en",
  "channels": {
    "preview": ["reviewed", "published"],
    "production": ["published"]
  },
  "actors": ["author", "editor"],
  "types": {
    "blog.post": { "urlPattern": "/{locale}/blog/{slug}" },
    "docs.api": { "urlPattern": "/{locale}/docs/api/{id}" }
  },
  "assetHosts": ["cdn.example.com"],
  "specs": {
    "public-api": { "en": "specs/public-api.en.json", "fr": "specs/public-api.fr.json" }
  }
}
```

- 频道的名称与数量由使用方定;某个 `stage` 是否进某个频道只看这里。
- `defaultLocale` 的正文文件是主稿;其余语言是译文,缺译文的语言不出页。
- 只有列在 `types` 里的类型可以出现在 `item.json` 的 `type` 中。
- `urlPattern` 必须含 `{locale}`,并含 `{slug}` 或 `{id}` 之一。

## 读取端

- 表结构由本仓的 `migrations/` 拥有,读取端不建表。
- 每个请求先按 `(source, channel)` 取频道指针,其后所有查询显式带 `release_id`。
- 渲染所需的配置(语言、`urlPattern`、外部资源域名)从该版本的 `releases.site` 读取。
- 正文在 `objects.body`,是页对象的规范 JSON;用 `PageObject` 解析后按 AST 渲染。遇到 `ref:<类型>:<键>` 链接
  与 `EntityCard` 时在渲染期解析实体,目标缺失则降级为纯文本。指向同步类型的引用由读取端解析成它自己的地址:
  `item:<命名空间>/<名称>` 是同步方的实体;`api.operation:<操作标识>` 是不经管线发布、由读取端按接口描述渲染的
  接口参考页(如 `ref:api.operation:listMarkets`),这样链接与部署环境无关。
- 按 `(类型, slug)` 查条目时注意:`docs.page` 这类 `multi` 类型的 slug 可能含 `/`(如 `api/authentication`)。
  读取端若按路径段拆分 URL,须把 `urlPattern` 里 `{slug}` 位置及其后的各段拼回,再按 `entries.slug` 查。
  空 slug(如文档站的介绍页或首页)管线不提供,由读取端特殊处理。

## 本仓的检查命令

| 命令 | 作用 |
|---|---|
| `pnpm run check:static` | lint 与类型检查 |
| `pnpm test` | 单元测试与本地 D1 上的集成测试 |
| `pnpm run gen:schemas` | 从 `contract/` 重新生成 `schemas/` |
| `pnpm run check:schemas` | 核对 `schemas/` 与重新生成的结果无差异 |
| `pnpm run smoke:consumer` | 把本仓打包装进独立项目,离线完成类型检查,并用安装得到的命令行对样本仓运行 `validate` 与 `build` |
| `bash scripts/remote-check.sh` | 对一个**测试用**的 D1 库与 R2 桶经真实接口跑一遍迁移、发布、读回比对、回滚与重复发布,结束时删掉测试数据。需要环境变量 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`、`REMOTE_CHECK_DATABASE`(测试库的名字或标识,原样传给命令行的 `--database`)、`REMOTE_CHECK_BUCKET`;不在 CI 里运行 |
