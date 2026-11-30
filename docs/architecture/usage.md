# 接入方式

> **状态**:校验与编译的命令行(`validate`、`build`)已实现;发布的命令行与可复用 GitHub 工作流尚未实现,
> 工作流输入与所需密钥的名称待发布任务确定后补入本文。首批使用方接入前不打 tag。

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
# 只校验(供内容仓的 PR 检查使用);--json 输出同一份问题清单
content-pipeline validate . [--json]

# 校验通过后按频道编译,写出版本包;输出目录必须不存在或为空
content-pipeline build . --channel production --commit <40 位提交号> --out <输出目录>
```

退出码:0 = 成功,1 = 有校验或编译错误(`build` 不写任何输出),2 = 用法或环境错误。校验规则、编译规则与版本包的
内容见 [pipeline.md](pipeline.md)。两个命令都只读内容仓,不访问网络,不需要任何凭据。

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
  与 `EntityCard` 时在渲染期解析实体,目标缺失则降级为纯文本。

## 本仓的检查命令

| 命令 | 作用 |
|---|---|
| `pnpm run check:static` | lint 与类型检查 |
| `pnpm test` | 单元测试与本地 D1 上的集成测试 |
| `pnpm run gen:schemas` | 从 `contract/` 重新生成 `schemas/` |
| `pnpm run check:schemas` | 核对 `schemas/` 与重新生成的结果无差异 |
| `pnpm run smoke:consumer` | 把本仓打包装进独立项目,离线完成类型检查,并用安装得到的命令行对样本仓运行 `validate` 与 `build` |
