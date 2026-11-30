---
status: approved
task: docs-readiness
date: 2026-11-30
approved_at: 2026-11-30 13:57
evidence_format: v1
plan_review_model: gpt-6-astra
plan_review_effort: high
impl_review_model: gpt-6.1-sol
impl_review_effort: high
---

# 方案:为文档类内容仓接入补齐能力(多段 slug、管线外的链接目标),并收掉几项使用中的毛刺

## 需求原文

> 我下一步准备迁移 docs 到新契约和管线。
>
> (对试转换结论的六项裁决)都按你推荐的来。
>
> 没做的事情你自己安排下是否需要做和优先度。

对齐结论(用户已裁决):文档仓迁移时**网址保持不变**,由管线支持多段 slug;指向「不经管线发布的页面」(由读取端自己渲染的接口参考页)
的链接,用管线登记的同步类型做软引用;介绍页的根地址由读取端特殊处理,管线不改。

**本任务交付**:管线 v0.2.0——让一个现有的文档仓能原网址接入所需的两项契约能力,加上首个使用方接入后暴露的五项小毛刺的修补。

评审模型:用户点名,已写入 frontmatter(plan 评审 `gpt-6-astra`、实现评审 `gpt-6.1-sol`,强度均为 `high`)。实现与修复由用户指定的模型的代理完成。

## 背景与目标

**威胁模型**(见 AGENTS.md「内容来源可信,检查只防误用」):内部项目的工具,内容仓由项目方维护,没有攻击者可控的输入。

首个使用方(一个 wiki / 博客内容仓)已用 v0.1.0 在正式环境发布成功。第二个使用方是一个现有的文档仓,对它做过一次不落盘的试转换
(结论摘要见 `assets/`):38 个手写页面转换后,v0.1.0 的校验与构建一次通过;正文 AST、标题 id、代码高亮与旧产物一致。卡点只有两处:

1. 现有网址是两段式(形如 `api/authentication`),而 v0.1.0 的 `slug` 不允许 `/`。试转换时的最小补丁见 `assets/pipeline-multisegment-slug.patch`。
2. 有一百多条链接指向不经管线发布的接口参考页;v0.1.0 只能写成绝对地址(预览环境也会跳到正式站)。

另有首次接入中实际遇到的毛刺,见 §3。

目标:文档仓能以原网址通过校验与构建;上述链接能写成与部署环境无关的引用;毛刺修掉。

## 改动范围

| 路径 | 内容 |
|---|---|
| `contract/primitives.ts`、`contract/envelope.ts`、`contract/types.ts`、`contract/release.ts`、`contract/site.ts` | 多段 slug(§1);同步类型 `api.operation`(§2) |
| `schemas/` | 随契约重新生成 |
| `validate/`、`compile/`、`bundle/` | 多段 slug 下的路径唯一性与链接解析;`api.operation` 软引用;`validate` 覆盖构建期检查(§3.1);svg 内嵌位图(§3.3) |
| `cli.ts`、`config.ts` | `validate --strict`(§3.2);`--database` 接受库名(§3.5) |
| `publish/` | 资源并行上传(§3.4);库名解析(§3.5) |
| `.github/workflows/publish.yml` | 新增输入 `strict`(默认 true),传给 `validate` |
| `scripts/smoke-consumer.sh` | 「包里不该有的目录」检查补上 `publish/` 的判断 |
| `test/` | 对应测试;样本仓按需补多段 slug 的单元 |
| `templates/` | `docs.page` 模板改为多段 slug 的示例 |
| `package.json`、`CHANGELOG.md` | 版本 0.2.0 |
| `docs/architecture/contract.md`、`pipeline.md`、`publishing.md`、`usage.md`、`docs/decisions/0006` 与索引 | 回写;更正「首批使用方接入前不打 tag」等过时表述 |

明确不动:`.ai-workflow/`、`.claude/`、`.githooks/`;`migrations/`(表结构不变);版本包的文件布局。

## 非目标

- 任何使用方仓库的迁移与读取端改造。
- 介绍页 / 首页这类「空 slug」的地址:由读取端特殊处理,管线不提供。
- 跨页锚点(`ref:<类型>:<id>#锚点`)、链接到仓级资源(下载)、缺译文时的自动回退重定向、按语言聚合的检索索引:现有内容都没有用到,不做。
- 清理旧版本;`generated` 类型的生成器(该类型保留现状,不在本任务删除)。
- 上一个任务评审的两条测试缺口、资源核对比对摘要、正文 `#锚点` 目标检查、散落文件报错。

## 实现方案

### 1. 多段 slug

- 类型注册表为每个类型增加一项 `slugSegments`:`single`(默认)或 `multi`。首批只有 `docs.page` 为 `multi`。
- `single` 的格式不变。`multi` 允许用 `/` 分成多段,每一段的格式与 `single` 相同;不允许空段、首尾的 `/`、`.` 或 `..` 作为一段。
- 发布侧 `entries.slug` 的行 schema 同步放开(列类型不变,不需要迁移)。
- `urlPattern` 里的 slug 占位原样代入(含其中的 `/`)。频道内最终页面路径唯一的检查不变——它比较的是算出的完整路径,
  所以「`a/b` 的单元」与「另一类型把 `a` 放在语言之后、`b` 放在后面」这类巧合同样会被发现。
- 同一类型内 `slug` 唯一的规则不变。不要求 slug 与目录路径一致(现状如此,保持)。

兼容性:对已有使用方是纯放宽,`CONTRACT_VERSION` 不变。读取端按 `(类型, slug)` 查条目时,`multi` 类型的 slug 可能含 `/`,在 `contract.md` 写明。

### 2. 同步类型 `api.operation`(管线外的链接目标)

- 注册表新增同步类型 `api.operation`:`source: sync`、无正文、无模板、无 `stage`;引用键格式为 `api.operation:<操作标识>`,
  操作标识的格式是字母、数字、点、下划线、短横线(常见的 OpenAPI `operationId` 写法)。
- 它与既有的同步类型 `item` 走同一套规则:正文里的 `ref:api.operation:<标识>` 与信封 `refs` 只校验格式(软引用),编译时**原样保留**为
  `ref:` 链接并记一条引用边,由读取端在渲染时解析成它自己的地址;目标是否存在不由管线判断。
- `site.json` 不需要为它配置 `urlPattern`(同步类型的地址归读取端)。

### 3. 使用中的毛刺

1. **`validate` 覆盖构建期检查**:目前 svg 内容、位图宽高、页对象体积只在 `build` 时检查,PR 上只跑 `validate` 时发现不了。
   改为 `validate` 对每个频道在内存里完整执行一次编译与打包(不写盘),把这些错误并入同一份错误清单。`build` 的行为不变。
2. **`validate --strict`**:带该选项时,警告(目前只有「译文过期」)也使退出码为 1。不带时行为不变。
   可复用工作流新增输入 `strict`(默认 true)并传给 `validate`:改了主稿而漏改译文的提交在 CI 上失败,而不是悄悄少一种语言。
3. **svg 内嵌位图**:`href` / `url(…)` 的值以 `data:` 开头时不算外部引用(设计工具导出的 svg 常内嵌位图)。其余判定不变。
4. **资源并行上传**:发布的资源步骤改为有限并发(固定上限 6),每个资源内部仍是「查 → 传 → 核对」;任一资源失败的处理与现在相同
   (该步骤 `incomplete`,重跑继续)。其余步骤仍然串行。
5. **`--database` 接受库名**:`migrate`、`publish`、`rollback` 的 `--database` 既可以是库标识,也可以是库名;是库名时先经接口按名字解析,
   找不到或重名时退出 2。可复用工作流的 `database` 输入随之两者皆可。

## 测试用例

| 编号 | 档位 | 前置条件 | 步骤 | 预期结果 | 证据形态 |
|---|---|---|---|---|---|
| TC-01 | A | 依赖已安装 | `pnpm run check:static` | 退出码 0 | `evidence.sh TC-01 -- pnpm run check:static` |
| TC-02 | A | 同上 | 多段 slug 的契约:`docs.page` 的 `a/b`、`a/b/c`;非法:空段、首尾 `/`、`.`、`..`、大写;`single` 类型带 `/`;生成的 JSON Schema 对同一批样本 | `multi` 类型的合法值通过、非法值被拒;`single` 类型带 `/` 被拒;JSON Schema 的结论与 Zod 一致 | 包住 `vitest run test/slug.test.ts`,exit 0 = 全部断言成立 |
| TC-03 | A | 同上 | 含多段 slug 的 `docs.page` 的样本仓:`validate`、两个频道 `build`;页面间互相 `ref:` 引用;导航引用;把版本包灌入本地 D1 并按 `(类型, slug)` 读回 | 全部成功;链接解析出的站内路径含原样的多段 slug;同类型重复的多段 slug 被拒;两个类型算出同一路径被拒;读回的 slug 与输入一致 | 包住 `vitest run test/multi-slug.test.ts` |
| TC-04 | A | 同上 | `api.operation`:正文里的 `ref:api.operation:<标识>`、信封 `refs` 指向它、导航里引用它;格式非法的标识 | 合法引用通过校验,编译后 AST 里保留 `ref:` 原样,`links` 有对应的引用边;格式非法被拒;不要求目标存在 | 包住 `vitest run test/api-operation.test.ts` |
| TC-05 | A | 同上 | `validate` 覆盖构建期检查:含违规 svg 的仓、页对象超过 256 KiB 的仓、位图无法读出宽高的仓;合法仓 | 三种情况 `validate` 都退出 1 并指出文件,且不写任何输出文件;合法仓退出 0,`--json` 输出与之前的形状一致 | 包住 `vitest run test/validate-build-checks.test.ts` |
| TC-06 | A | 同上 | `--strict`:含一份过期译文的仓,分别带与不带 `--strict`;无警告的仓带 `--strict` | 带时退出 1 且清单里该条仍标为警告;不带时退出 0;无警告的仓退出 0 | 包住 `vitest run test/validate-strict.test.ts` |
| TC-07 | A | 同上 | svg:`href` 与 `url(…)` 为 `data:` 内嵌位图的图;指向外部地址的图 | 前者通过,后者仍被拒 | 包住 `vitest run test/assets.test.ts` |
| TC-08 | A | 同上 | 并行上传:含 40 个资源的版本包经测试替身发布;其中一个资源上传确定失败;重跑 | 同时在途的资源请求数不超过 6 且大于 1;失败时退出 1(原因码与串行时相同:注入的确定失败为 `rejected`)且指针未动;重跑后退出 0,桶内资源齐全且与串行发布的结果相同〔机械性更正:原文「失败时退出 1(`incomplete`)」;理由:plan 评审 R-01 已采纳,§3.4 要求失败处理与现在相同,而现有 publish/failure.ts 只把结果未知映射为 incomplete、确定被拒映射为 rejected;见实现记录 D-01〕 | 包住 `vitest run test/publish-parallel.test.ts` |
| TC-09 | A | 同上 | 库名解析:`--database` 传库名、传库标识、传不存在的库名、接口返回两个同名库 | 前两种都发布成功且请求发往同一个库;后两种退出 2,不发任何写请求 | 包住 `vitest run test/database-name.test.ts` |
| TC-10 | A | 环境变量给出令牌、账户、测试库与测试桶 | `scripts/remote-check.sh`(以库名传入),其样本含多段 slug 的 `docs.page` 与 `api.operation` 引用 | 远端的迁移、发布、读回比对、回滚、重复发布全部通过;输出不含令牌与任何标识 | `evidence.sh TC-10 -- bash scripts/remote-check.sh`,exit 0 = 全部断言成立 |
| TC-11 | A | 依赖已安装 | 完整套件与既有检查:`pnpm test`、`scripts/check-schemas.sh`、`scripts/smoke-consumer.sh` | 都以 0 退出 | `evidence.sh TC-11 -- bash -c 'pnpm test && bash scripts/check-schemas.sh && bash scripts/smoke-consumer.sh'` |
| TC-12 | B | — | 可复用工作流的静态事实:新增输入 `strict` 且默认 true;`validate` 步骤据此带上 `--strict`;`database` 输入的说明写明两种取值 | 逐项可在文件里指出 | `.github/workflows/publish.yml` 的 `文件:行号` 引用 |

TC-12 取 B 档的理由同上一个任务:可复用工作流只有被另一个仓库调用时才运行;它的实际运行由使用方升级到 v0.2.0 时验证。

## 风险与回滚

- **`validate` 变慢**:每个频道多做一次内存构建。现有两个使用方的规模(几十到一百多个单元)下构建不到 1 秒,可接受。
- **`strict` 默认开启对已接入使用方的影响**:升级到 v0.2.0 后,仓里若有过期译文,CI 会从成功变为失败。现有使用方当前是 0 警告;CHANGELOG 写明这一行为变化与关闭方法。
- **多段 slug 与读取端**:读取端若按路径段拆分 URL 来查 slug,需要把余下的各段拼回。写进 `contract.md` 与 CHANGELOG。
- **并行上传与接口限速**:并发上限固定为 6,遇到 429 走既有的「结果未知」重试。
- 回滚:使用方按 tag 钉版本,不升级即不受影响;本任务只对测试库与测试桶做远端写入。
