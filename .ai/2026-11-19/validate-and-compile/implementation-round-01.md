---
task: validate-and-compile
round: 01
date: 2026-11-30
---

# 实现记录:第 01 轮

实现在 2026-11-19 开始,中途因外部原因暂停,2026-11-30 续完;任务目录不变。证据以带 `final` 标签的文件为终态
(终态代码上一次性重跑全部 16 条)。

## 本轮改动

| 文件 | 改动摘要 |
|---|---|
| `docs/decisions/0004-release-bundle-interface.md`、`docs/decisions/README.md` | 先于代码落盘:版本包作为校验 / 编译与发布之间的接口,新增顶级目录 `bundle/` 的理由;索引加一行 |
| `validate/issues.ts` | 问题清单:严重度、文件、定位、原因;稳定排序;文本行格式 |
| `validate/fs.ts` | 读取边界:逐级 `lstat` 拒绝符号链接;先按体积上限检查再读;目录项按名称排序 |
| `validate/repo.ts` | 读仓:发现单元、`item.json` 与仓级输入的解析、frontmatter(YAML)拆分与体积检查、语言文件规则、过期译文(警告并按不存在处理)、正文解析 |
| `validate/assets.ts` | 资源来源 → 仓内路径;资源文件的存在、扩展名、体积检查;信封与导航里的资源字段枚举 |
| `validate/cross.ts` | 跨单元公共检查:`id` / `slug` 唯一、词表、硬引用 / 软引用、导航的页、资源引用 |
| `validate/channel.ts` | 按频道的检查:频道外的硬引用、页面路径冲突、被滤除的导航条目(警告) |
| `compile/parse.ts` | MDX → AST 草稿:显式映射表 `HANDLERS`,表外节点与未登记的组件属性一律报错并给行号;标题 id、目录、搜索文本、引用与图片的收集 |
| `compile/highlight.ts` | Shiki 双主题高亮 → `colors` + `lines`;未知语言按纯文本 |
| `compile/assets.ts` | svg 的四种字符串级检查;经 `finalizeAsset` 定稿;位图宽高 |
| `compile/page.ts` | 填入站内链接、定稿后的图片引用与宽高、高亮结果;按契约校验、规范序列化、摘要、256 KiB 上限 |
| `bundle/project.ts` | 频道投影;导航滤除频道外的 Git 条目、去掉因此变空的分组 |
| `bundle/build.ts` | 资源定稿 → 逐页编译 → 各表行(引用边按完整主键归并、资源按(摘要, 文件名)归并)→ 组装清单与 `releaseId` |
| `bundle/write.ts` | 版本包写盘(清单最后写) |
| `cli.ts`、`config.ts` | 命令行 `validate` / `build`、参数与退出码;`site.json` 的读取 |
| `contract/bundle.ts`、`contract/index.ts` | 版本包清单与包内行 schema(由既有行 schema `omit` 掉 `release_id`)、包内路径、`computeReleaseId`、行文件的序列化 / 解析、`withReleaseId`、`verifyBundle`;统一导出 |
| `contract/types.ts` | 资源来源三种写法(`assetSource` 分单元 / 仓级两种范围、`parseAssetSource`);注册表登记 `assetFields`;`wiki.site` 的 `l10n.tagline`;`eventKind`、`guideKind` 枚举 |
| `contract/envelope.ts`、`contract/inputs.ts` | 图标 schema 支持「仓级范围」;导航图标只接受 `/assets/…` 与 `https` |
| `contract/release.ts` | `created_at`、`activated_at` 改为规范化的定宽写法;`toEntryRow` 把 `data` 里登记的资源字段换成定稿引用 |
| `contract/primitives.ts`、`contract/site.ts` | 体积类别 `body`(512 KiB)、`asset`(5 MiB);`urlPattern` 必须含 `{locale}` |
| `schemas/` | 重新生成(7 个文件有变化:资源来源的 pattern、枚举、`tagline` 不进 JSON Schema 仍为短文本字典) |
| `templates/` | `blog.post/og.png` 占位分享图(1200×630)、`site.json`;`wiki.event` / `wiki.guide` 模板的占位取值改为枚举内的 `other` / `guide`;`blog.post/en.mdx` 的提示语 |
| `test/`(新增) | `repo-fixture.ts`、`bundle-helpers.ts`;`cli`、`validate-unit`、`validate-cross`、`symlinks`、`channels`、`compile-reject`、`compile-ok`、`locales`、`assets`、`bundle`、`bundle-d1`、`determinism`、`build-guards` 13 个测试文件;样本仓 `test/fixtures/repos/valid/` |
| `test/`(调整既有) | `envelope`(`l10n`)、`types`(枚举、资源来源、资源字段)、`site`(`urlPattern`)、`limits`(新类别)、`inputs` 与 `fixtures/cases.ts`(导航图标)、`migration`(资源字段换引用、定宽时间)、`activation`(定宽时间与新用例)、`templates`(改用示例 `site.json`、占位分享图) |
| `scripts/smoke-consumer.sh` | 构建产物路径随之调整;把传递依赖钉到本仓锁文件的版本;用安装得到的命令行对样本仓运行 `validate` 与 `build`,并用包根导出的 `verifyBundle` 核对 |
| `package.json`、`pnpm-lock.yaml`、`tsconfig.json` | 新依赖;`build` 编译全部源码到 `dist/`(包根导出改指 `dist/contract/index.js`,导出内容不变);`bin`;lint / 格式化 / 类型检查纳入新目录;`engines.node >= 22.18`。`pnpm-workspace.yaml` 无需改动 |
| `.github/workflows/ci.yml` | 增加「消费侧冒烟」一步 |
| `README.md`、`AGENTS.md` | 各改一处过时的「代码尚未实现 / 尚未生成」表述 |
| `docs/architecture/` | 新增 `pipeline.md`;回写 `README.md`(导航与进度)、`overview.md`、`contract.md`(§0、§1.2–§1.5、§2、§2.1、§4–§8,新增 §10 版本包)、`publishing.md`(发布的输入与分工)、`usage.md` |
| `CHANGELOG.md` | Unreleased:Added 与 Changed(契约接受范围的调整) |

新依赖(均钉确切版本,发布时间都早于安装日一天以上):

| 包 | 版本 | 类别 | 用途 |
|---|---|---|---|
| `unified` | 11.0.5 | 运行时 | 解析管线 |
| `remark-parse` | 11.0.0 | 运行时 | Markdown 解析 |
| `remark-gfm` | 4.0.1 | 运行时 | 表格、删除线;任务列表与脚注被识别后拒绝 |
| `remark-mdx` | 3.1.1 | 运行时 | MDX 语法(JSX、表达式、ESM)的解析;只解析不执行 |
| `shiki` | 4.6.0 | 运行时 | 代码块编译期双主题高亮 |
| `github-slugger` | 2.0.0 | 运行时 | 标题 id |
| `yaml` | 2.9.1 | 运行时 | frontmatter 解析 |
| `image-size` | 2.1.0 | 运行时 | 读位图宽高(只读文件头) |
| `@types/mdast` | 4.0.4 | 开发 | 语法树类型 |
| `mdast-util-mdx` | 3.0.0 | 开发 | MDX 节点的类型 |

## plan 评审 minor 交接

| 来源 | 内容 | 处置 |
|---|---|---|
| 01/R-18 | 工程检查配置尚未纳入新增源码目录 | 已在 plan 修订中解决(改动范围表列入);本轮实现处理:`tsconfig.json` 的 `include` 与 `package.json` 的 prettier 范围纳入 `validate/`、`compile/`、`bundle/`、`cli.ts`、`config.ts`,TC-01 覆盖 |
| 02/R-06 | TC-08 将正文引用与信封引用归并后的条数写错 | 已在 plan 修订中解决(改为按完整主键归并、共三条边);实现与 TC-08 按修订后的文字 |
| 02/R-07 | TC-04 把导航不允许的单元相对路径也列入全部通过的正例 | 已在 plan 修订中解决(导航正例只有仓级路径与白名单地址,单元相对写法为反例);TC-04 按修订后的文字 |
| 02/R-08 | TC-06 的「同一个仓」表述混合了应隔离的成功与失败场景 | 已在 plan 修订中解决(各场景用独立的样本变体);`test/channels.test.ts` 每个场景一个变体 |
| 02/R-09 | 版本包行校验及 expected 的表述应明确如何复用现有发布契约 | 已在 plan 修订中解决;实现:`BUNDLE_ROW_SCHEMAS` 由既有行 schema `omit({release_id})` 得到,`expected` 直接用 `ExpectedCounts` |

## 修复对照

不适用(第 1 轮)。

## 测试结果

除 TC-01、TC-15 外均为 (b) 形态:`exit: 0` = 该文件内全部断言成立;被测命令的退出码在正文里逐场景记录
(形如 `[场景] <名称> | 命令: … | 退出码: N`)。实际包住的命令见 D-02。

| 编号 | 档位 | 结果 | 证据 |
|---|---|---|---|
| TC-01 | A | pass | TC-01-final.log(首跑 TC-01.log 同为通过) |
| TC-02 | A | pass | TC-02-final.log(15 条断言用例,17 个场景;合法仓与多错误仓、用法错误均以独立进程运行取真实退出码) |
| TC-03 | A | pass | TC-03-final.log(17 条;四种体积边界各「恰等于上限 / 超 1 字节」) |
| TC-04 | A | pass | TC-04-final.log(39 条:20 个错误变体、19 个正例) |
| TC-05 | A | pass | TC-05-final.log(12 条:五种链接 × validate / build,另含仓根输入文件是链接) |
| TC-06 | A | pass | TC-06-final.log(13 条:甲–己) |
| TC-07 | A | pass | TC-07-final.log(28 条:方案列出的十种情形及其变体,每条断言行号且输出目录不存在) |
| TC-08 | A | pass | TC-08-final.log(13 条) |
| TC-09 | A | pass | TC-09-final.log(7 条) |
| TC-10 | A | pass | TC-10-final.log(16 条) |
| TC-11 | A | pass | TC-11-final.log(19 条) |
| TC-12 | A | pass | TC-12-final.log(6 条;本地 D1) |
| TC-13 | A | pass | TC-13-final.log(2 条) |
| TC-14 | A | pass | TC-14-final.log(4 条) |
| TC-15 | A | pass | TC-15-final.log(26 个测试文件、964 条全部通过) |
| TC-16 | A | pass | TC-16-final.log、TC-16-r2.log。**首跑(evidence 目录里不带标签的那一份)为失败(exit 1),不作为通过的证据**:冒烟脚本在独立项目里离线安装时,传递依赖解析到了上游新发的版本(本机仓库里没有)。修复:脚本把传递依赖钉到本仓锁文件的版本(`scripts/smoke-consumer.sh`,在改动范围内)。修复后重跑通过 |

evidence 目录里不带标签的 `TC-NN.log` 是 `final` 之前的一次运行(当时的代码比终态多一条「单元不得嵌套」的检查,
见停车场 P-2);除 TC-16 那一份失败外其余均通过。

## 与方案的偏差

| 编号 | 类型 | 内容 | 原因 | 处置 |
|---|---|---|---|---|
| D-01 | 替代 | 方案写「样本内容仓放在 `test/fixtures/repos/`:合法仓 + 错误变体」。实现只把**合法仓**入库(`test/fixtures/repos/valid/`),错误变体由测试在临时目录里从合法仓复制后按场景改动得到(`test/repo-fixture.ts` 的 `variant`) | 变体有一百多个,其中体积边界的变体单个达 5 MiB,符号链接变体需要指向仓外的链接,逐个入库既臃肿也不可靠;派生的方式保证每个变体与合法仓只差一处 | 如实记录;每个变体仍「各含一种错误」,测试断言错误只出现在被改动的那个单元 / 文件 |
| D-02 | 替代 | 方案证据形态写 `vitest run test/<文件>.test.ts`;实际包住的是 `pnpm exec vitest run test/<文件>.test.ts --reporter=verbose` | 默认报告器不打印通过用例的控制台输出,加 `--reporter=verbose` 才能在证据里看到逐场景的被测命令退出码(方案对 (b) 形态的要求);`pnpm exec` 只是定位本仓安装的 vitest。与上一个任务的做法一致 | 如实记录;被测文件与断言不变 |
| D-03 | 替代 | AGENTS.md 技术栈表写 MDX 编译用 `@mdx-js/mdx`;实现用同一项目的解析插件 `remark-mdx`(加 `unified`、`remark-parse`、`remark-gfm`),不引 `@mdx-js/mdx` | 本任务只需要把 MDX 解析成语法树再转换成契约 AST,不需要 `@mdx-js/mdx` 的「编译成 JS」部分;方案的依赖项写的是「MDX 解析」 | 如实记录;AGENTS.md 的技术栈表不在本任务改动范围,见停车场 P-1 |
| D-04 | 收窄 | 方案 §2 第 1 层写「每个文件先 `checkSize`」。资源文件只对**被引用到的**做体积、扩展名与存在性检查;单元目录或 `assets/` 里没有被任何字段引用的文件不读取、不检查(符号链接仍会报错) | 未被引用的文件不进版本包;逐个读取无用文件没有收益 | 如实记录;`pipeline.md` 已写明 |

方案没有写明、由实现补定的取值与行为(不属于范围外的新增,但需要用户知情,见最终汇报):命令行的 `bin` 名
`content-pipeline`;文本输出一行的格式与 `--json` 的形状;高亮主题 `github-light` / `github-dark`;
`tagline` 至多 500 个字符;标题文字生成不出 id 时用占位词 `section`;frontmatter 用 YAML 解析;
词表文件的 `vocabulary` 必须与文件名一致;正文文件名必须是 `<语言标签>.mdx`;默认拒绝下另外明确拒绝的写法
(引用式链接与图片、代码块上 `title="…"` 以外的附加信息、没有替代文本的图片、站内绝对路径形式的链接);
`build` 不接受 `--json`;`verifyBundle` 的核对项清单(含清单必须是规范序列化、对象必须被译文行引用);
清单里的 `commit` 沿用 `ReleaseRow.commit_sha` 的格式(40 或 64 位),命令行只接受 40 位;
包的构建产物布局改为 `dist/contract/…` + `dist/cli.js`。

## 停车场

- **P-1** `AGENTS.md` 的目录约定表没有 `bundle/`,技术栈表仍写 `@mdx-js/mdx`、测试 Vitest 等;本任务对 AGENTS.md 只允许改一处过时表述,未动。建议后续任务补上 `bundle/` 一行并把 MDX 一栏改成实际使用的包。
- **P-2** 嵌套单元:单元目录的子目录里若还有 `item.json`,目前不会被当作单元、也不报错(子目录属于该单元的资源)。实现中曾加过一条「单元不得嵌套」的报错,因不在方案范围内已删除。是否要报错由后续任务决定。
- **P-3** 使用方以 git 依赖安装本包时不会继承本仓的锁文件,传递依赖会解析到当时的最新版本;高亮结果理论上可能随之变化(直接依赖 `shiki` 已钉确切版本)。是否改为发布带锁定依赖的产物,留给分发 / 发布任务。
- **P-4** `validate` 不做只在构建时才做的检查(svg 的禁用内容、位图能否读出宽高、编译后页对象的体积),所以存在「`validate` 通过而 `build` 失败」的情形。是否把这三项提前到 `validate`,由后续任务决定。
- **P-5** 正文里 `#锚点` 链接的目标是否存在没有检查(方案未要求)。
- **P-6** `taxonomy/` 下三个固定文件名之外的文件、`content/` 下不属于任何单元的散落文件,目前被忽略、不报错。
- **P-7** 既有基线样本 `test/fixtures/ast-baseline/` 里含上一个任务入库的真实域名字样(与本任务无关,未动);是否处理由用户决定。

## 评审模型与工作流版本

- 用户 2026-11-30 点名:实现评审用 `gpt-6.1-sol`、推理强度 `high`。已按其要求在 plan.md frontmatter 写入
  `impl_review_model` / `impl_review_effort`;这是 plan.md 在批准后的唯一改动。
- 本任务的方案评审与本轮实现在工作流模板 1.4.0 下完成;送审前仓库已升级到模板 1.6.0(提交 `6944ed9`),
  证据已用新版 `evidence-check.sh` 核验通过。
