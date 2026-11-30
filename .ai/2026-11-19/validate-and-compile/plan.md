---
status: approved
task: validate-and-compile
date: 2026-11-19
approved_at: 2026-11-19 14:37
evidence_format: v1
impl_review_model: gpt-6.1-sol
impl_review_effort: high
impl_fix_max_rounds: 4
---

# 方案:内容仓的校验与编译(产出可发布的版本包),并清理契约 v1 的停车场

## 需求原文

> 在我设想中,docs 和 content 经历一样的 ci 流程将数据内容上传到 CF。
>
> 我希望还是将数据文本都存在 GitHub 中,借由 ci 发布而不要用数据后台。
>
> (契约 v1 收尾时)停车场都记入后续任务,继续下一个。下一个任务能否把停车场中的一起解决掉?

对齐结论:本任务做管线的前两步——校验与编译;写入 D1 / R2 与指针切换是下一个任务。契约 v1 小结里的 11 条停车场并入本任务。
辅助性的检查保持简单,验收只列具体情形。

**本任务交付**:一个命令行,读入内容仓,按契约校验,把正文编译为 AST,产出一个自包含的「版本包」目录(发布任务的唯一输入);
并处理契约 v1 遗留的 11 条停车场。

## 背景与目标

契约 v1 已定义信封、类型、AST、表结构与路径,但还没有任何代码去读一个真实的内容仓。本任务补上「读仓 → 校验 → 编译 → 版本包」:

1. `validate`:只校验,给出带文件位置的错误清单;供内容仓的 PR 检查使用。
2. `build`:校验通过后,按指定频道投影、编译,写出版本包。
3. 版本包的形状与契约的表一一对应,发布任务不需要再理解内容仓的目录结构。

## 改动范围

| 路径 | 内容 |
|---|---|
| `docs/decisions/0004` 与索引 | 先于代码落盘:版本包作为校验 / 编译与发布之间的接口,以及新增顶级目录 `bundle/` 的理由 |
| `validate/` | 读仓与校验:发现单元、体积与结构校验、跨单元规则(§2) |
| `compile/` | MDX → AST、目录、搜索用文本、引用边、资源定稿(§3) |
| `bundle/` | 频道投影与版本包的写出(§4) |
| `cli.ts`、`config.ts` | 命令行入口(`validate`、`build`)与参数、`site.json` 的读取 |
| `contract/bundle.ts`、`contract/index.ts` | 版本包的形状与 `releaseId` 算法(§4),作为构建方与发布方的唯一接口定义 |
| `contract/types.ts`、`contract/envelope.ts`、`contract/inputs.ts`、`contract/release.ts`、`contract/primitives.ts`、`contract/limits.ts`、`contract/site.ts` | 契约修补(§5):资源来源语法、资源字段登记、`l10n` 键、枚举、时间写法、新的体积类别、`urlPattern` 的占位要求 |
| `schemas/` | 随契约修补重新生成 |
| `templates/` | `blog.post` 的占位分享图、一份示例 `site.json` |
| `test/` | 新增校验、编译、版本包的测试;样本内容仓放 `test/fixtures/repos/`;**同步调整受契约收紧影响的既有样本与断言**(既有样本里的 `eventKind`、`guideKind` 取值,模板测试对目录内容的假设) |
| `scripts/smoke-consumer.sh` | 扩展为在独立安装后的项目里实际运行命令行(§1) |
| `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`tsconfig.json` | 新依赖(MDX 解析、代码高亮、标题 id、frontmatter 解析、位图尺寸读取);构建覆盖全部源码目录;`bin` 入口与 `files`;lint / 格式化 / 类型检查纳入新目录;`engines` |
| `.github/workflows/ci.yml` | 增加消费侧冒烟一步 |
| `README.md`、`AGENTS.md` | 只改已过时的「代码尚未生成」两处表述 |
| `docs/architecture/` | `overview.md`、`contract.md`、`publishing.md`、`usage.md` 回写;新增 `pipeline.md`(校验规则、编译规则、版本包形状) |
| `CHANGELOG.md` | Unreleased 条目 |

明确不动:`.ai-workflow/`、`.claude/`、`.githooks/`;`migrations/`(表结构不变)。

## 非目标

- 写入 D1 / R2、指针切换、回滚、清理;可复用 GitHub 工作流。归发布任务。
- 正文模式为 `generated` 的类型(如 `docs.api`):本任务**不支持**。`validate` 校验其 `item.json` 及适用的公共检查(唯一性、词表、引用),并要求**不带**正文文件——「主稿存在」不适用于这类单元;
  `build` 仅当这类单元进入目标频道时报错「尚不支持」,不进入目标频道时照常构建。从接口描述生成页面是单独的任务,届时再定生成器的接口。
- **依赖历史的规则**:`id` 永不改、`workflow` 只追加、改 `slug` 须登记重定向,都需要与上一次发布或 Git 历史比较。本任务只校验当前快照,
  不检查这三条;「按契约校验」不包含它们。
- 正文里的远程图片:不支持,正文图片只能引用仓内资源(§3)。信封里的 `icon`、`seo.ogImage` 仍可用白名单域名的绝对地址。
- svg 的清洗改写:只做「含禁用内容则拒绝」的检查(§3)。
- 任何使用方仓库的迁移;增量构建与缓存;全文检索。

## 实现方案

### 1. 命令行与分发

- `validate <仓目录> [--json]`:对 `site.json` 配置的**每个频道**都做检查。退出码 0 = 无错误;1 = 有校验错误;2 = 用法或环境错误
  (缺参数、目录不存在、未知选项)。错误逐条输出:文件相对路径、定位(字段路径或行号)、原因;`--json` 输出同一份清单。
- `build <仓目录> --channel <频道> --commit <提交号> --out <目录>`:只做公共检查与**目标频道**的检查;有错误即退出 1、不写任何输出。
  `--channel` 不在 `site.json` 里、`--commit` 不是 40 位十六进制、输出目录已存在且非空,退出 2。
- 分发:`build` 脚本把全部源码目录编译到 `dist/`;`package.json` 的 `bin` 指向编译后的命令行入口,`files` 包含它运行所需的全部产物。
  契约的包根导出不变。

### 2. 校验

内容仓的目录约定:`site.json` 在仓根;`content/` 下**含有 `item.json` 的目录就是一个单元**,单元内除 `item.json` 外是各语言正文文件与
该单元的资源文件;`taxonomy/`、`redirects.json`、`navigation.json`、`assets/`(仓级资源)在仓根。

**读取边界**:扫描与读取时,仓内任何位置的符号链接一律报错,不跟随;因此不会读到仓外内容,也不会因循环链接而不终止。

错误汇总后一起报出,不在第一个错误处停下。分三层:

1. **单文件**:每个文件先 `checkSize`(§5 增加原始正文与资源两个类别),再按契约解析。
2. **单元内**:主稿存在;`required` 类型正文非空;`generated` 类型不得带正文文件;译文的 `sourceDigest` 不等于主稿全文摘要时视为**过期**——
   给出警告(不算错误),该语言按「不存在」处理:不产生译文行、对象与引用边,指向它的引用退到默认语言。
3. **跨单元(公共)**:
   - 同一类型内 `id` 唯一、`slug` 唯一。
   - `authors`、`category`、`tags` 能在对应词表中找到。
   - 信封 `refs`、正文引用、`navigation.json` 的 `pages`:目标是 Git 类型时必须存在于仓内(**硬引用**);目标是同步类型时只校验格式(**软引用**)。
   - 资源引用(正文图片、`icon`、`seo.ogImage`、类型登记的资源字段、导航分组图标):仓内路径必须存在、扩展名在白名单内;
     绝对地址必须是 `https` 且域名在 `assetHosts`(正文图片不允许绝对地址)。
4. **按频道**(对一个频道做投影后):
   - 进入该频道的单元硬引用了不在该频道的 Git 单元 → 错误。
   - 该频道内每个 (类型, 单元, 语言) 的最终页面路径互不相同;不同类型或不同语言算出同一路径 → 错误。
   - 导航里指向**不在该频道的 Git 单元**的条目,从该频道的导航中滤除并警告;因此变空的分组一并去掉。指向同步类型的条目不参与频道过滤,原样保留。

**资源来源的写法**(契约修补,见 §5):`./x` 或不带前缀的相对路径 = 相对所在单元目录;`/assets/x` = 仓根的 `assets/`;
或白名单域名的 `https` 地址。任何形式都不允许 `..`。`navigation.json` 不属于任何单元,其图标只接受后两种。

### 3. 编译

每个进入频道的 (单元, 语言) 处理一次。不执行内容里的任何代码。

- **空正文**:`optional` 类型的正文为空时不产生页对象;该语言的译文行照常产生,`object_sha256` 为空。
- **默认拒绝**:解析结果里的每一种节点、每一个 JSX 属性,都必须在一张显式的映射表里;表外的一律报错并给出行号。
  映射表覆盖契约 AST 白名单内的节点。明确报错的常见情形:一级标题(页面标题来自 frontmatter)、任务列表、脚注、原始 HTML、
  `import` / `export`、`{表达式}`、未登记的组件、组件的未登记属性、带协议以外写法的裸相对链接。
- **转换**:标题生成稳定的 id(同页重复时加序号);代码块在编译期做双主题高亮,产出契约的 `colors` + `lines`;未知语言按纯文本。
- **链接**:`ref:<type>:<id>` 指向 Git 类型时解析为该语言的站内路径(按 `site.types` 的 `urlPattern`;目标没有该语言或该语言已过期时
  退到 `defaultLocale`);指向同步类型时原样保留。`#锚点`、`https` / `http` / `mailto` 外链原样保留。
- **引用边**:来自信封 `refs` 与正文引用,**按 `links` 表的完整主键归并**:主键相同的只记一条。正文引用的来源语言是该语言,
  信封 `refs` 的来源语言为空,二者主键不同、各自保留;`rel` 不同也各自保留。
- **资源定稿**:被引用的仓内资源经 `finalizeAsset` 得到最终摘要与路径,引用处替换为最终路径;位图读出宽高写入 `img`。
  资源清单按 (摘要, 文件名) 归并:多处引用同一文件只记一条,内容相同而文件名不同记为两条。
  svg 只检查不改写:含 `<script`、事件属性、`<foreignObject`、指向外部的引用,四种情形之一即拒绝。
- **目录与搜索文本**:按契约的 `toc`、`structuredData` 形状生成。
- 页对象按规范序列化(键排序、无多余空白)后计算摘要并检查 256 KiB 上限。

确定性:同一版本的工具、同一输入、同一组构建参数,输出逐字节相同(不含时间戳、不依赖文件系统的遍历顺序)。

### 4. 版本包(定义在 `contract/bundle.ts`)

构建方只写「由内容决定」的数据;「由发布过程决定」的数据由发布方补齐。

| 文件 | 内容 |
|---|---|
| `release.json` | `releaseId`、`source`、`channel`、`commit`、`contractVersion`、`site` 快照、`expected`、`files`(下列每个文件的路径、摘要、大小) |
| `rows/<表名>.ndjson` | 八张表:`entries`、`entry_locales`、`entry_tags`、`links`、`redirects`、`taxonomy_terms`、`nav`、`release_assets`;一行一条,行按主键排序。包内行的 schema **由契约既有的行 schema 派生、仅省略 `release_id` 列**——发布方写入时统一补上 |
| `objects/<sha256>.json` | 页对象;`objects` 表的行由发布方根据这些文件写入(摘要 = 文件名,`size` = 字节数) |
| `assets/<sha256>/<文件名>` | 定稿后的资源字节 |

- **不在包内、由发布方负责**:`releases` 行的 `created_at`、`status`、`assets_verified`;整张 `channel_pointers`;R2 上的清单文件
  (内容即 `release.json`)。
- **`expected`**:沿用契约既有的计数结构,不另立字段:八张表各自的行数与对象数。资源数就是 `release_assets` 的行数,
  `assets/` 下的文件数必须与它相等。
- **`releaseId`** = 对「去掉 `releaseId` 字段的 `release.json`」做规范序列化后的 sha256。因为其中含 `source`、`channel`、`commit`、
  `contractVersion`、`site` 快照与每个文件的摘要,所以只改标题、导航或词表,换来源、频道或提交,都会得到不同的 `releaseId`;
  同一输入重复构建得到相同的 `releaseId`。空版本(没有任何单元进入频道)同样可以构建。
- 发布方读包时必须先核对每个文件的摘要与 `releaseId`,不符即拒绝(本任务在 `contract/bundle.ts` 提供核对函数并测试)。

### 5. 契约修补(含停车场条目的处置)

| # | 条目 | 处置 |
|---|---|---|
| 1 | `README.md`、`AGENTS.md` 的过时表述 | 改两处表述 |
| 2 | `data` 里的资源字段 | 注册表为类型登记资源字段(`blog.post.heroImage`、`wiki.site.logo`);校验与资源定稿对它们一视同仁 |
| 3 | 各类型的 `l10n` 键 | `wiki.site` 登记 `tagline`(可选,网站条目的一句话简介——现有网站目录数据里的本地化描述即此用途);其余类型暂无 |
| 4 | `blog.post` 模板缺占位分享图 | 模板目录补一张小的占位 png |
| 5 | 模板缺示例 `site.json` | `templates/site.json`;模板测试改为用它 |
| 6 | 相对资源路径的解析规则 | **资源来源语法改为 §2 的三种写法**(信封的 `icon`、`seo.ogImage`、登记的资源字段、导航图标共用);`site.specs` 所用的相对路径类型不变 |
| 7 | CI 未跑消费侧冒烟 | CI 加一步 |
| 8 | `engines` 与类型擦除 | `engines.node` 改为 `>=22.18` |
| 9 | `eventKind`、`guideKind` | 收紧为枚举。`eventKind`:update / release / operation / tournament / rule-change / other;`guideKind`:guide / glossary / explainer。取值刻意保持通用,更细的区分用标签 |
| 10 | `created_at`、`activated_at` 的写法 | 契约要求与发布时间相同的定宽写法 |
| 11 | 整数字段限于安全整数 | 保持现状,在 `contract.md` 写明为项目约定;不改代码 |
| 新 | 体积类别 | `checkSize` 增加 `body`(单个正文文件的原始字节,上限 512 KiB)与 `asset`(单个资源文件,上限 5 MiB) |
| 新 | `urlPattern` | 必须含语言占位,并含 slug 或 id 占位之一,否则 `site.json` 不合法 |

以上改动契约的接受范围。尚无使用方接入、也未打 tag,按契约 v1 的约定可直接调整,`CONTRACT_VERSION` 不变。

## 测试用例

样本内容仓放在 `test/fixtures/repos/`:

- **合法仓**:覆盖五个有正文的 Git 类型(不含 `generated` 类型)、两种语言、三种仓级输入、单元内与仓级资源、一个正文为空的 `wiki.site`、
  一份有效译文与一份过期译文。成功路径的用例都用它。
- **错误变体**:各含一种错误。其中一个变体含进入频道的 `docs.api` 单元,用于「尚不支持」的拒绝。

除 TC-01、TC-15 外,用例都由测试程序在内部调用命令行或模块并断言,证据形态为 (b):退出码 0 = 该文件内全部断言成立;
测试输出里逐场景记录被测命令的退出码。

| 编号 | 档位 | 前置条件 | 步骤 | 预期结果 | 证据形态 |
|---|---|---|---|---|---|
| TC-01 | A | 依赖已安装 | `pnpm run check:static`(lint、格式、类型检查,范围含新增目录) | 退出码 0 | (a) `evidence.sh TC-01 -- pnpm run check:static` |
| TC-02 | A | 同上 | 对合法样本仓运行 `validate`(文本与 `--json`);另测用法错误:缺参数、目录不存在、未知选项、`build` 的非法频道、非法提交号、非空输出目录 | 合法仓退出 0、无错误(过期译文只出现在警告里)。对一个同时含多个校验错误与一条警告的仓,文本与 `--json` 两种模式都退出 1,`--json` 可解析,两份清单逐条一致(文件、字段或行号、原因、错误 / 警告的分类)。六种用法错误都退出 2 且不写输出 | (b) 包住 `vitest run test/cli.test.ts` |
| TC-03 | A | 同上 | 单文件与单元内的错误变体:`item.json` 超体积、正文文件超 `body` 上限、资源超 `asset` 上限、frontmatter 超限、缺必填、frontmatter 非法、缺主稿、`required` 类型正文为空、`generated` 类型带正文文件;一个仓内同时含三种错误 | 每个变体退出 1,错误指向正确的文件与字段;同时含三种错误的仓一次报出三条;体积类用例覆盖「恰等于上限通过、超一字节被拒」。另:不带正文文件的合法 `generated` 单元 `validate` 通过 | (b) 包住 `vitest run test/validate-unit.test.ts` |
| TC-04 | A | 同上 | 跨单元的错误变体:重复 `id`、重复 `slug`、词表里没有的作者 / 分类 / 标签、指向不存在单元的硬引用、导航指向不存在的页、资源文件不存在、扩展名不在白名单、绝对地址域名不在 `assetHosts`、正文图片用绝对地址、路径含 `..`、导航图标用单元相对写法;正例:指向同步类型的软引用、三种资源来源写法在 `icon`、`seo.ogImage`、`heroImage`、`logo` 上各一次,导航图标用仓级路径与白名单地址两种写法各一次 | 每个错误变体退出 1 并定位到出错文件;正例全部通过 | (b) 包住 `vitest run test/validate-cross.test.ts` |
| TC-05 | A | 同上 | 符号链接:单元目录、`item.json`、正文文件、资源文件分别是指向仓外的符号链接;`content/` 下一个指向上级目录的循环链接 | 五种情况都退出 1 并指出链接位置;不读取链接目标;循环链接不导致挂起 | (b) 包住 `vitest run test/symlinks.test.ts` |
| TC-06 | A | 同上 | 频道(各场景用独立的样本变体):(甲)已发布的页硬引用仅预览可见的页;(乙)导航含三类条目——指向已发布页、指向仅预览可见页、指向同步类型——且某分组只含仅预览可见页;(丙)两个类型的 `urlPattern` 分别为「语言在前、slug 在后」与「slug 在前、语言在后」,并有 slug 恰为语言标签的单元,使不同类型不同语言算出同一路径;(丁)`urlPattern` 缺语言占位;(戊)`urlPattern` 既无 slug 也无 id 占位;(己)含语言与 id 占位的 `urlPattern` | (甲)`build` 生产频道退出 1 并指出引用,`build` 预览频道成功,`validate` 报出生产频道的那条错误;(乙)生产频道的导航保留已发布页与同步类型条目、去掉仅预览可见页并有警告、空分组被移除,预览频道全部保留;(丙)构建退出 1 并指出两个冲突的页;(丁)(戊)`site.json` 不合法;(己)合法 | (b) 包住 `vitest run test/channels.test.ts` |
| TC-07 | A | 同上 | 编译的拒绝情形:`import`、`export`、`{表达式}`、未登记组件、组件带未登记属性、原始 HTML、裸相对链接、一级标题、任务列表、脚注 | 每种都报错并给出行号;不产生输出 | (b) 包住 `vitest run test/compile-reject.test.ts` |
| TC-08 | A | 同上 | 编译合法正文:标题(含同页重复)、列表、表格、代码块(已知语言与未知语言)、`Callout`、`EntityCard`、图片、三种链接;同一目标在单语言正文里被引用两次、在 `refs` 里重复出现两次、并以另一种 `rel` 在 `refs` 里再出现一次 | 产物通过契约的 AST 校验;重复标题的 id 互不相同;代码块调色板下标合法;`ref:` 到 Git 类型被解析为站内路径、到同步类型原样保留;`toc`、`structuredData` 与标题一致;该目标共三条引用边:正文一条、`refs` 的两种 `rel` 各一条 | (b) 包住 `vitest run test/compile-ok.test.ts` |
| TC-09 | A | 同上 | 译文与空正文(合法仓):有效译文、过期译文、只有主稿、正文为空的 `wiki.site` | 有效译文正常产生译文行、对象与引用边;过期译文的语言没有译文行、对象与引用边,指向它的引用退到默认语言;正文为空的条目有译文行、`object_sha256` 为空、不产生对象文件,`expected` 的对象数不含它 | (b) 包住 `vitest run test/locales.test.ts` |
| TC-10 | A | 同上 | 资源:单元内图片与仓级图片;同一文件被多处引用;内容相同而文件名不同的两个文件;导航分组的 `image` 与 `imageDark`;一张合法 svg 与四张各含一种禁用内容的 svg | 引用全部替换为最终路径(含版本包 `nav` 行里的图标),每个被引用的资源都在 `release_assets` 中、其字节与 `assets/` 下的文件一致,且与版本包 `assets/` 中文件的摘要一致;位图宽高写入 `img`;同一文件只有一条资源记录,同内容不同名有两条;合法 svg 通过,四张违规 svg 各自被拒 | (b) 包住 `vitest run test/assets.test.ts` |
| TC-11 | A | 同上 | 版本包:对合法仓 `build`;再分别只改一个标题、只改导航、换频道、换提交号、换来源标识各构建一次;构建一个没有任何单元进入频道的空版本 | 文件齐全;每行通过包内行 schema 的校验且不含 `release_id`,补入 `releaseId` 后通过契约既有的行 schema;`expected` 等于实际计数,`assets/` 文件数等于 `release_assets` 行数;`release.json` 的 `files` 与磁盘一致;核对函数通过;五种改动各得到与原版不同的 `releaseId`;空版本可构建;篡改包内任一文件后核对函数拒绝 | (b) 包住 `vitest run test/bundle.test.ts` |
| TC-12 | A | 本地 D1(miniflare) | 只用 `contract/bundle.ts` 定义的内容读取 TC-11 的版本包,按契约写序灌入本地 D1(发布方负责的字段由测试按契约规则生成),执行就绪检查与首次激活 | 就绪检查通过并变为 `ready`;首次激活成功;按指针读回一页的元数据与正文对象,与版本包一致 | (b) 包住 `vitest run test/bundle-d1.test.ts` |
| TC-13 | A | 依赖已安装 | 确定性:同一样本仓、同一参数构建两次到两个目录;把样本仓复制一份并打乱文件创建顺序后构建第三次 | 三个输出目录逐字节相同 | (b) 包住 `vitest run test/determinism.test.ts` |
| TC-14 | A | 同上 | `build` 的拒绝与放行:校验有错误的仓;含进入目标频道的 `generated` 单元的仓;含 `generated` 单元但它不进入目标频道的仓;原始正文未超限而编译后的页对象恰等于 256 KiB 的仓、超出 1 字节的仓 | 前两种退出 1 并说明原因(后者为「尚不支持」),不写任何输出文件;`generated` 单元不进入目标频道时构建成功;页对象恰等于上限时成功,超出 1 字节时退出 1、指出对应的正文文件且不写任何输出 | (b) 包住 `vitest run test/build-guards.test.ts` |
| TC-15 | A | 同上 | 完整测试套件 `pnpm test`(含契约 v1 的既有测试,以及本任务对契约修补的用例:枚举内外取值、`tagline` 与未登记的 `l10n` 键、定宽与非定宽时间写法、三种资源来源写法、示例 `site.json` 与全部模板) | 退出码 0 | (a) `evidence.sh TC-15 -- pnpm test` |
| TC-16 | A | 已执行构建 | Schema 漂移检查;消费侧冒烟:把本仓打包装进临时目录里的独立项目(不联网),在其中导入契约,并用安装得到的命令行对一个小样本仓运行 `validate` 与 `build` | `scripts/check-schemas.sh` 无漂移;冒烟脚本里类型检查通过,`validate` 退出 0,`build` 产出的版本包通过核对函数 | (b) 断言脚本:依次运行 `scripts/check-schemas.sh` 与 `scripts/smoke-consumer.sh`,exit 0 = 都通过 |

## 风险与回滚

- **MDX 解析器的边界情形**:默认拒绝靠映射表保证——表外的节点与属性一律报错,所以解析器产生了预料之外的节点时是构建失败而不是静默丢弃;
  产物另须通过契约的 AST 校验。
- **代码高亮的主题与版本**:高亮结果随库版本变化,会改变页对象摘要。应对:依赖钉确切版本;确定性只承诺「同一版本的工具」。
- **标题 id 的算法**:与既有文档站产物不保证逐字相同;迁移时如需保留旧锚点,在迁移任务里处理。
- **svg 检查是字符串级的**:只覆盖 §3 列出的四种情形,不承诺拦住所有危险内容。
- 本任务不触碰任何线上资源,回滚即回退提交。
