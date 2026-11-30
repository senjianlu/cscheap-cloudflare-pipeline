---
task: docs-readiness
round: 01
date: 2026-11-30
---

# 实现记录:第 01 轮

评审模型:**用户点名**。plan.md frontmatter 已有 `plan_review_model: gpt-6-astra`、`plan_review_effort: high`、
`impl_review_model: gpt-6.1-sol`、`impl_review_effort: high` 四个字段,本轮没有改动它们。实现由用户指定的 Opus 5.5(xhigh)
代理完成。plan 评审的 1 条 minor 与 3 条建议全部采纳,具体落法由主代理转达(见「plan 评审 minor 与建议交接」)。

## 本轮改动

| 文件 | 改动摘要 |
|---|---|
| `contract/primitives.ts` | 新增 `MULTI_SLUG_PATTERN`、`MultiSlug`(以单个 `/` 分隔的若干段,每段同 `SLUG_PATTERN`,总长至多 200);`Slug` 不变 |
| `contract/types.ts` | 注册表的 Git 类型可登记 `slugSegments`(`SLUG_SEGMENTS`:`single` 缺省 / `multi`),`docs.page` 为 `multi`;`slugSegmentsOf`、`slugSchemaOf`;新增同步类型 `api.operation`(`body: none`、默认图标 `braces`、引用键 `[A-Za-z0-9_.-]{1,128}`,与 `OperationId` 同格式) |
| `contract/envelope.ts` | 信封的 `slug` 按类型取 `slugSchemaOf(type)`(提升必填同处组合,所以生成的 JSON Schema 也按类型不同) |
| `contract/release.ts` | `EntryRow.slug` 放开为 `MultiSlug`(段数是否符合类型由信封判定;列类型与表结构不变) |
| `contract/site.ts` | 只补 `buildUrl` 的注释:占位符原样代入,多段 slug 的 `/` 保留 |
| `schemas/`(7 份) | 随契约重新生成:`docs.page` 的 slug 模式;各类型 `refs[].target` 与导航 `pages[]` 的全局引用模式加入 `api.operation` |
| `validate/repo.ts` | 过期译文的警告原因提为常量 `STALE_TRANSLATION_MESSAGE`(供 `--strict` 按原因识别,问题清单的形状不变) |
| `compile/assets.ts` | svg 检查:`href` / `url(…)` 的值以 `data:`(不分大小写)开头时不算外部引用;拒绝原因的文字相应补上「或 data: 内嵌数据」 |
| `bundle/build.ts` | 组装逻辑抽成内部的 `assemble`;`buildBundle` 行为不变;新增 `checkBuild(repo, projection)`:内存里完整构建一次、只返回问题,且不对进入频道的 `generated` 类型报「尚不支持」 |
| `cli.ts` | `validate` 改为异步:对每个频道,公共检查与该频道检查都无错误时调用 `checkBuild`,各频道相同的问题去重后并入清单;`--strict`(只把过期译文升级为失败,`--json` 的 `ok` 与退出码一致,文本汇总行注明原因);`build` 与发布侧命令拒绝 `--strict`(退出 2);`migrate`/`publish`/`rollback` 的 `--database` 经 `resolveDatabase` 解析(步骤名「解析库名」,只记耗时不记标识;找不到或重名退出 2);用法说明更新 |
| `publish/client.ts` | `DATABASE_ID_PATTERN`(UUID,不分大小写)与 `resolveDatabase`:形如 UUID 原样返回不发请求;否则 `GET …/d1/database?name=&page=&per_page=1000` 分页取回(至多 20 页),按名字精确比较 |
| `publish/publish.ts` | `ASSET_CONCURRENCY = 6` 与 `forEachLimited`:资源步骤有限并发;任一失败后不再开始新的项、等已开始的结束、原样抛出最先发生的错误(失败分类不变);其余步骤仍串行 |
| `.github/workflows/publish.yml` | 新增输入 `strict`(boolean,默认 true),校验步骤据此带 `--strict`;`database` 输入的说明写明标识或库名两种取值 |
| `scripts/smoke-consumer.sh` | 「包里不该有的目录」的正则补上 `publish` |
| `scripts/remote-check.sh` | 见偏差 D-04:命令行收到 `REMOTE_CHECK_DATABASE` 原值(库名由命令行解析;辅助程序自己的查询仍自行解析标识);样本 = 合法仓副本 + 两个多段 slug 的 `docs.page`(正文与信封引用 `api.operation:listMarkets`);新增读回断言 `check-docs` |
| `templates/docs.page/item.json` | 示例 slug 改为 `guides/example-page` |
| `package.json`、`CHANGELOG.md` | 版本 0.2.0;CHANGELOG 新增 `[0.2.0] - 2026-11-30`,含「行为变化」一节(`strict` 默认开启与关闭方法、`multi` 类型的 slug 可能含 `/`、`validate` 现在也报构建期错误) |
| `docs/architecture/contract.md` | 信封 `slug` 的多段规则;注册表的 `slugSegments` 与 `api.operation`;同步类型与软引用的说明;`entries.slug` 与唯一索引可能含 `/`;§2.1 补一句 validate 的构建期检查不因 generated 报错;§9 更正「首批使用方接入前不打 tag」 |
| `docs/architecture/pipeline.md` | `validate --strict` 与退出码;`--json` 的 `ok` 与退出码一致;多段 slug 的路径代入与唯一性;新增「5. 构建期检查(只在 validate)」;删掉「只在构建时才做的检查不在校验范围内」;svg 表格补 `data:` |
| `docs/architecture/publishing.md` | `--database` 的库名解析;资源步骤的有限并发与失败分类;并发组按 `database` 原值区分的提示;已验证清单补充 |
| `docs/architecture/usage.md` | 状态行更正(已按 tag 接入);`validate --strict` 与构建期检查;`--database` 两种取值与令牌权限;工作流输入 `strict`;读取端对多段 slug 与 `api.operation` 的处理;remote-check 的说明 |
| `docs/decisions/0006-docs-repo-readiness.md`(新)、`docs/decisions/README.md` | 项目决策 0006 与索引;0006 注明 0002 里「首批使用方接入前不打 tag」已过时(决策记录不回改) |
| `test/slug.test.ts`(新) | TC-02:注册表的 `slugSegments`;`docs.page` 合法 / 非法样本经 Zod 与生成的 JSON Schema(Ajv)结论一致;single 类型带 `/` 被拒;判别联合;`EntryRow.slug` |
| `test/multi-slug.test.ts`(新) | TC-03:含两个多段 slug 的 `docs.page` 的样本仓:validate、两个频道 build、互引解析出的路径、导航与引用边、经替身灌入本地 D1 后按 (类型, slug) 读回;同类型重复的多段 slug、两个类型算出同一路径、single 类型带 `/` 都被拒 |
| `test/api-operation.test.ts`(新) | TC-04:注册表与引用键格式;正文 `ref:`、`EntityCard`、信封 `refs`、导航引用 `api.operation`:validate 通过、AST 原样保留、引用边、导航原样保留;三处的非法标识被拒 |
| `test/validate-build-checks.test.ts`(新) | TC-05:违规 svg、页对象超限、位图读不出宽高时 validate 退出 1 并指出文件,且仓里文件不变;合法仓退出 0、`--json` 的键与之前一致;已发布的 `docs.api`:validate 通过、build 仍报「尚不支持」 |
| `test/validate-strict.test.ts`(新) | TC-06:含过期译文的仓带 / 不带 `--strict`(JSON 与文本两种输出);无警告的仓;只有导航滤除警告的仓带 `--strict` 仍退出 0;`build`、`migrate` 拒绝 `--strict` |
| `test/publish-parallel.test.ts`(新) | TC-08:40 个资源的版本包;并发数上下限;确定被拒(403)→ `rejected`、结果未知(持续 503)→ `incomplete`、读回不符 → `verify-failed`,指针未动,重跑后与「请求逐个发出」的串行发布结果逐表逐对象相同;D1 请求从不重叠 |
| `test/database-name.test.ts`(新) | TC-09:传库名 / 库标识 / 大写库标识 / 子串同名的库;不存在的库名、重名、列库被拒;`migrate`、`rollback` 传库名与不存在的库名 |
| `test/assets.test.ts` | TC-07:原先断言 `data:` 被拒的两个样本(与 §3.3 的新规则相反)移出拒绝清单;新增 `data:` 内嵌位图放行(href、xlink:href、表现属性、style 属性、`<style>` 块大写 `DATA:`)与外部地址仍被拒(含与 `data:` 混用、`data/x.png` 相对路径) |
| `test/build-guards.test.ts` | 页对象超限 1 字节的用例:原断言「validate 退出 0」改为「validate 退出 1 并指出该正文文件」(§3.1 声明的行为变化) |
| `test/types.test.ts` | 注册表摘要与 `SYNC_TYPE_KEYS` 加入 `api.operation` |
| `test/cloudflare-fake.ts` | 替身的库标识改为 UUID 形状(`DATABASE`),另导出库名 `DATABASE_NAME`;支持列库接口(子串匹配)与按库标识路由(别的标识 404);请求记录增加 `database`、`listName`;`Paced` 改为排队放行(资源步骤会同时发出多个请求);`run` 的场景日志把库标识显示为 `<库标识>` |
| `test/publish-resume.test.ts` | 直接调用 `publishBundle` 处的库标识改用 `DATABASE` 常量 |

`config.ts` 在改动范围内,但这次不需要改动。

## plan 评审 minor 与建议交接

| 来源 | 内容 | 处置 |
|---|---|---|
| plan/01/R-01 | 资源上传失败统一记为 incomplete,与承诺保留的现有失败分类矛盾 | 本轮实现处理:`forEachLimited` 原样抛出最先发生的错误,由既有的 `inStep` / `failureOf` 分类——确定被拒仍是 `rejected`、读回不符仍是 `verify-failed`、只有结果未知是 `incomplete`。TC-08 断言注入的确定失败(HTTP 403)得到 `rejected`,并另测 `incomplete`、`verify-failed` 两类;plan 测试表 TC-08 按机械性更正回写(D-01) |
| plan/01/A-01 | §3.2「目前只有译文过期警告」不准确,导航滤除也会产生警告 | 本轮实现处理:`--strict` 只把过期译文这一种警告升级为失败,导航滤除的警告在 strict 下仍只是警告(TC-06 有用例);pipeline.md、usage.md、CHANGELOG 写明;方案 §3.2 的表述更正记为 D-02 |
| plan/01/A-02 | §3.1 的完整构建会额外使 validate 拒绝频道内的 generated 类型 | 本轮实现处理:`checkBuild` 不对 generated 类型报「尚不支持」,validate 对这类单元的行为保持 v0.1.0 现状,`build` 的拒绝不变(TC-05 有用例);记为 D-03 的一部分 |
| plan/01/A-03 | TC-10 以库名设置环境变量不能验证 CLI 的库名解析 | 本轮实现处理:`scripts/remote-check.sh` 把 `REMOTE_CHECK_DATABASE` 原值传给命令行,证据里每条命令都有「[解析库名] 已找到同名的库」;该文件不在方案的改动范围表内,记为 D-04 |

## 修复对照

无(第 1 轮)。

## 评审建议处置

无(第 1 轮)。

## 测试结果

| 编号 | 档位 | 结果 | 证据 |
|---|---|---|---|
| TC-01 | A | pass | TC-01.log |
| TC-02 | A | pass | TC-02.log |
| TC-03 | A | pass | TC-03.log |
| TC-04 | A | pass | TC-04.log |
| TC-05 | A | pass | TC-05.log |
| TC-06 | A | pass | TC-06.log |
| TC-07 | A | pass | TC-07.log |
| TC-08 | A | pass | TC-08.log |
| TC-09 | A | pass | TC-09.log |
| TC-10 | A | pass | TC-10.log |
| TC-11 | A | pass | TC-11.log |
| TC-12 | B | pass | `.github/workflows/publish.yml:34`(新增输入 `strict`)与 `:38`(`default: true`);`:94`(校验步骤取 `inputs.strict`)与 `:97`–`:98`(为 true 时给 `validate` 带上 `--strict`);`:17`(`database` 的说明写明「标识或库名」两种取值及解析规则) |

补充(不作为任一用例的唯一证据):

- TC-10:真实接口全程 147 秒(证据末行「共 147 秒」)。命令行每次都收到库名并自行解析(每次约 1.1–1.5 秒)。
  资源步骤(样本 8 个资源):首次上传 5745 ms,其余三次只核对 2215–2741 ms;作为对照,v0.1.0 串行时同一样本在
  `.ai/2026-11-30/publish/evidence/` 的两份远端证据里是首次上传 17882 ms 与 54056 ms、只核对 5127–12850 ms
  (网络条件不同,只作量级参考)。留证后按值核对证据:令牌、账户标识、
  库名、桶名各出现 0 次,UUID 形状 0 处,32 位十六进制 0 处;结束时 `check-clean` 断言测试数据已清掉。
- TC-11:`pnpm test` 为 41 个测试文件、1168 个用例全部通过(改动前 34 个文件、1084 个用例)。

## 与方案的偏差

| 编号 | 类型 | 内容 | 原因 | 处置 |
|---|---|---|---|---|
| D-01 | 替代 | TC-08 预期的机械性更正:原文「失败时退出 1(`incomplete`)」改为「失败时退出 1(原因码与串行时相同:注入的确定失败为 `rejected`)」,已在 plan 测试表原单元格内就地更正并标注。方案 §3.4 正文「该步骤 `incomplete`」同理按「原因码与串行时相同」实现(正文不改) | plan 评审 R-01(已采纳):§3.4 要求失败处理与现在相同,而现有 `publish/failure.ts` 只把结果未知映射为 `incomplete`,确定被拒是 `rejected`,读回不符是 `verify-failed`;原文与该要求自相矛盾 | 已实现;TC-08 另测三类失败各自的原因码 |
| D-02 | 替代 | 方案 §3.2「带该选项时,警告(目前只有「译文过期」)也使退出码为 1」改为:`--strict` 只把「译文过期」这一种警告升级为失败;「导航条目因目标不在该频道而被滤除」的警告在 strict 下仍只是警告 | plan 评审 A-01(已采纳):导航滤除是分频道发布的正常情形,若一并升级,默认开启 strict 会让导航含草稿页的正常仓在 CI 上失败 | 已实现;文档与 CHANGELOG 按此表述;TC-06 有用例 |
| D-03 | 收窄 | 方案 §3.1「validate 对每个频道在内存里完整执行一次编译与打包」:① 不对进入频道的 `generated` 类型报「尚不支持」;② 只在公共检查与该频道检查都没有错误时执行(与 `build` 的门槛相同);③ 各频道构建出的同一条问题只报一次 | ① plan 评审 A-02(已采纳),非目标写明 generated 类型保留现状;② 前置检查有错时(如资源缺失、引用断开)构建会把同一问题再报一遍;③ 同一资源在两个频道里各报一次属于重复 | 已实现;已知影响:仓里同时有前置错误与构建期错误时,后者要等前者修掉后才报出(pipeline.md 已写明门槛) |
| D-04 | 追加 | 修改 `scripts/remote-check.sh`(方案「改动范围」表未列此文件):命令行改为收到 `REMOTE_CHECK_DATABASE` 原值;样本改为合法仓副本加两个多段 slug 的 `docs.page` 与 `api.operation` 引用;新增读回断言 `check-docs` | 方案 TC-10 本身要求「`scripts/remote-check.sh`(以库名传入),其样本含多段 slug 的 `docs.page` 与 `api.operation` 引用」,不改该脚本做不到;plan 评审 A-03 指出这一点并建议补入改动清单,主代理转达为「全部采纳」并指定了落法 | 已实现(依主代理 2026-11-30 转达的评审处置);改动范围表的遗漏请用户在汇报时确认 |

## 停车场

- `docs/decisions/0002` 与 CHANGELOG `[0.1.0]` 一节仍有「首批使用方接入前不打 tag」字样:决策记录与历史版本条目按约定不回改,
  0006 已注明该句过时;是否需要在 0002 顶部加注由用户决定。
- 可复用工作流的并发组按 `database` 输入的原值区分:同一个库一次传库名、一次传库标识会落进不同的组。目前只在文档里提示
  「固定用一种写法」;若要根治,需要在工作流里先解析再分组。
- `scripts/remote-check.sh` 的辅助程序仍自带一份「库名 → 库标识」的解析(给它自己的直接查询用),与命令行的
  `resolveDatabase` 重复。
- `validate` 的构建期检查只在前置检查无错误时进行(D-03 ②):若希望一次报出全部问题,可改为对前置检查出错的单元单独跳过。
- 合法样本仓里有一份有意的过期译文(`spring-update` 的 `fr`),所以对它运行 `validate --strict` 会失败;`smoke-consumer.sh`
  与 `remote-check.sh` 都不带 `--strict`。
