# Changelog

本文件记录 cscheap-cloudflare-pipeline 的版本历史,体例遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/),
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。使用方按 tag 钉版本:破坏性的契约或写入变更升主版本。

## [Unreleased]

- 将 CI 的推送分支改为默认分支 master，修正 macOS 上 Schema 漂移自检失败的问题，消费侧离线测试固定使用仓库声明的 pnpm 版本。
- 工作流模板升级到 1.8.1，保留项目评审约定。

## [0.2.0] - 2026-11-30

让一个现有的文档仓能以原网址接入所需的两项契约能力,加上首个使用方接入后暴露的几项毛刺的修补。
`CONTRACT_VERSION` 仍为 1;对按 v0.1.0 接入的使用方,除下面「行为变化」所列外行为不变。项目决策 0006。

### 行为变化(升级前请读)

- **可复用工作流新增输入 `strict`,默认 `true`**:校验步骤带上 `validate --strict`,仓里有过期译文(改了主稿而没改译文)
  时校验失败、不发布任何频道;0.1.0 只给出警告并跳过该语言。要保持旧行为,在调用处写 `strict: false`。
  只有过期译文这一种警告受影响;「导航条目因目标不在该频道而被滤除」的警告在 `--strict` 下仍只是警告。
- **`multi` 类型的 slug 可能含 `/`**:`docs.page` 的 `slug` 可写成多段(如 `api/authentication`),`entries.slug`
  随之可能含 `/`。读取端按 `(类型, slug)` 查条目时,若按路径段拆分 URL,须把 `urlPattern` 里 `{slug}` 及其后的各段拼回。
  其余类型的 slug 规则不变。
- `validate` 在内存里对每个频道完整构建一次,所以 svg 的禁用内容、读不出宽高的位图、超过 256 KiB 的页对象这类原本
  只有 `build` 才报的错误,`validate` 现在也报(退出 1)。进入频道的 `generated` 类型不受影响。

### Added

- 类型注册表的 `slugSegments`(`single` 缺省 / `multi`)与 `slugSegmentsOf`、`slugSchemaOf`;基础类型 `MultiSlug`、
  `MULTI_SLUG_PATTERN`。首批只有 `docs.page` 为 `multi`。
- 同步类型 `api.operation`:不经管线发布、由读取端渲染的接口参考页。`ref:api.operation:<操作标识>`、信封 `refs`
  与导航都可引用它,只校验格式,编译后原样保留并记引用边。
- `validate --strict`:过期译文也以 1 退出(该条仍标为警告,`--json` 的 `ok` 为 `false`)。
- `migrate`、`publish`、`rollback` 的 `--database`(与可复用工作流的 `database` 输入)接受库名:形如 UUID 的值按库标识
  使用;否则经列库接口查出唯一的同名库,找不到或有重名时以 2 退出,不发任何写请求。

### Changed

- svg 检查:`href` / `url(…)` 的值以 `data:` 开头时不算指向外部的引用(设计工具导出的 svg 常内嵌位图);其余判定不变。
- 发布的资源步骤改为有限并发(同时至多 6 个),每个资源内部仍是「查 → 传 → 核对」;任一资源失败的原因码与串行时相同,
  重跑即可继续。其余步骤仍串行。
- `scripts/remote-check.sh` 把 `REMOTE_CHECK_DATABASE` 原样传给命令行(库名由命令行解析),样本加入多段 slug 的
  `docs.page` 与 `api.operation` 引用。`scripts/smoke-consumer.sh` 的「包里不该有的目录」检查补上 `publish/`。
- `templates/docs.page` 的示例 slug 改为多段写法。
- 文档:`docs/architecture/` 的 contract、pipeline、publishing、usage 随之更新,并更正「首批使用方接入前不打 tag」等过时表述。

## [0.1.0] - 2026-11-30

首个可用版本:内容契约 v1、校验与编译(版本包)、发布(`migrate` / `publish` / `rollback`)与可复用工作流。

### Changed

- AI 工作流模板由 1.4.0 升级到 1.6.0(评审只拦产品缺陷与设计错误、结论由脚本推导、证据由机器核验;plan 评审默认上限 5 → 3 轮;
  可按任务指定评审模型);项目定制已重新套用。

### Added

- 采用 ai-workflow-template 1.4.0,并按「Node 命令行 + 契约库」栈定制:AGENTS.md 技术栈与目录约定、
  评审关注点、架构总览与项目决策 0001。
- 内容契约 v1(`contract/`,`CONTRACT_VERSION = 1`):使用方配置 `site.json` 与 `createContract(site)`、公共信封
  `item.json`、frontmatter 与语言文件规则、类型注册表(`blog.post`、`wiki.site`、`wiki.event`、`wiki.guide`、
  `docs.page`、`docs.api`,同步类型 `item`)、仓级输入(词表、重定向、导航)、正文 AST 与组件注册表
  (`Callout`、`EntityCard`)、R2 路径与资源定稿、体积上限。
- D1 迁移 `migrations/0001_init.sql`(版本、频道指针、内容寻址正文、条目、译文、标签、引用边、重定向、资源清单、
  词表、导航),以及就绪、首次激活、切换、回滚的 SQL(`contract/release.ts`,已在本地 D1 上验证)。
- 由 Zod 生成的 JSON Schema(`schemas/`,11 份)与各 Git 类型的脚手架模板(`templates/`)。
- 工程骨架与本仓 CI:lint、类型检查、测试、JSON Schema 漂移检查;消费侧冒烟脚本。
- 文档:`docs/architecture/` 的 overview、contract、publishing、usage;项目决策 0002、0003。

- 校验与编译的命令行 `content-pipeline`(`validate/`、`compile/`、`bundle/`、`cli.ts`、`config.ts`):
  - `validate <仓目录> [--json]`:单文件、单元内、跨单元与按频道的检查,给出带文件位置的错误与警告清单;
  - `build <仓目录> --channel --commit --out`:校验通过后把 MDX 编译为 AST(默认拒绝未登记的语法与组件、
    编译期双主题高亮、资源定稿、svg 检查),写出自包含的版本包;同一输入的输出逐字节相同。
- 版本包接口 `contract/bundle.ts`:清单、包内行的 schema(由既有行 schema 派生,省略 `release_id`)、
  `releaseId` 算法与读包时的核对函数 `verifyBundle`;项目决策 0004。
- 模板:`blog.post` 的占位分享图、示例 `templates/site.json`。
- CI 增加消费侧冒烟(在独立安装的项目里运行命令行)。文档新增 `docs/architecture/pipeline.md`。

- 发布的命令行(`publish/`):
  - `migrate --database`:把尚未应用的迁移应用到目标库,已应用的记在库内的 `pipeline_migrations` 表;
  - `publish <版本包目录> --database --bucket [--no-activate]`:经 Cloudflare REST API 把版本包写入 D1 / R2,
    核对后置为就绪并切换频道指针。写入是幂等补齐,中断后原样重跑即可继续;同一个版本包重复发布结果相同;
  - `rollback --database --source --channel [--to]`:把指针指回上一个或指定的版本,只改指针。

  账户标识与令牌只从环境变量 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` 读取。项目决策 0005。
- 可复用工作流 `.github/workflows/publish.yml`(`workflow_call`):校验 → 迁移 → 逐频道构建并发布;
  输入 `pipeline-ref`、`channels`、`database`、`bucket`、`content-path`、`activate`,密钥两项。
- 契约补充批量写入的语句(`batchInsertSql`、`batchRowValues`、`batchColumns`、`INSERT_RELEASE_SQL`、
  `READ_RELEASE_SQL`、`COUNT_RELEASE_ROWS_SQL`)与迁移记录表名 `MIGRATIONS_TABLE`;表结构不变。
- 远端检查脚本 `scripts/remote-check.sh`(对测试用的库与桶跑一遍真实的发布与回滚)。

### Changed

- svg 检查里「指向外部的引用」只在它起作用的位置找:`href` 看标签属性,`url(…)` 看 `<style>` 块、`style` 属性与
  表现属性的值;`<text>`、`<title>`、`<desc>` 等处的文字里出现同样的字样不再被拒。
- 新增 `.prettierignore`,排除 `test/fixtures/`(内容样本不让格式化工具改写)。

契约 v1 的接受范围有以下调整(尚无使用方接入、未打 tag,`CONTRACT_VERSION` 不变):

- **资源来源的写法**:`./x` 或不带前缀的相对路径 = 相对所在单元目录;`/assets/x` = 仓根的 `assets/`;
  或白名单域名的 `https` 地址。`navigation.json` 的图标只接受后两种。此前只接受不带前缀的相对路径与 `https` 地址。
- 类型注册表为类型登记 `data` 里的资源字段(`blog.post.heroImage`、`wiki.site.logo`);`toEntryRow` 把它们换成
  定稿后的引用(此前 `data` 原样写入)。
- `wiki.site` 的 `l10n` 登记 `tagline`。
- `wiki.event.eventKind` 收紧为枚举(update / release / operation / tournament / rule-change / other),
  `wiki.guide.guideKind` 收紧为枚举(guide / glossary / explainer);此前是任意 slug。
- `releases.created_at`、`channel_pointers.activated_at` 的行 schema 只接受规范化的定宽 UTC 写法。
- `checkSize` 增加 `body`(单个正文文件,512 KiB)与 `asset`(单个资源文件,5 MiB)。
- `urlPattern` 必须含 `{locale}`(此前只要求含 `{slug}` 或 `{id}`)。
- 包的构建产物改为 `dist/contract/…` 加命令行 `dist/cli.js`;包根导出的内容不变。`engines.node` 改为 `>=22.18`。

尚未实现:清理旧版本、从接口描述生成页面。首批使用方接入前不打 tag。
