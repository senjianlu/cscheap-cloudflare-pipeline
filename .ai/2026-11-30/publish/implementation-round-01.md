---
task: publish
round: 01
date: 2026-11-30
---

# 实现记录:第 01 轮

评审模型:**用户点名**。plan.md frontmatter 已有 `plan_review_model: gpt-6-astra`、`plan_review_effort: high`、
`impl_review_model: gpt-6.1-sol`、`impl_review_effort: high` 四个字段(用户原话见 plan「需求原文」),本轮没有改动它们。

## 本轮改动

| 文件 | 改动摘要 |
|---|---|
| `publish/client.ts`(新) | D1 查询接口与 R2 对象接口的 REST 客户端;出站请求、时钟、等待经依赖注入;请求结果三分(确定成功 / 确定被拒 / 结果未知)与结果未知时的重放;令牌只进请求头 |
| `publish/failure.ts`(新) | 原因码、`PublishFailure`(原因码 + 停在哪一步)、带步骤名与耗时的日志辅助 |
| `publish/pointer.ts`(新) | 读指针;「执行切换语句 → 回读 → `judgeActivation`」,结果未知时先回读、回读也失败报 `outcome-unknown`。发布的激活与回滚共用 |
| `publish/publish.ts`(新) | 发布编排:核对版本包 → 读现状 → 资源 → 正文对象 → 版本行 → 八张表 → 清单 → 资源已核对 → 就绪(回读)→ 激活;分批(`splitBatches`、`BATCH_LIMITS`);目录版 `BundleReader` |
| `publish/rollback.ts`(新) | 回滚:读指针 → 定目标 → 切换 → 判定 |
| `publish/migrate.ts`(新) | 迁移执行:记录表、每个迁移与其记录同一请求、结果未知时先重查记录 |
| `cli.ts` | 新增 `migrate`、`publish`、`rollback` 三个命令与用法说明;`main` 增加可注入的运行环境参数(环境变量、fetch、时钟、等待、迁移目录) |
| `config.ts` | `loadCredentials`:从环境变量读账户标识与令牌,缺哪个报哪个的名称 |
| `contract/release.ts` | 补充语句与常量:`INSERT_RELEASE_SQL`、`READ_RELEASE_SQL`、`batchInsertSql`、`batchColumns`、`batchRowValues`、`COUNT_RELEASE_ROWS_SQL`、`MIGRATIONS_TABLE`;表结构不变 |
| `.github/workflows/publish.yml`(新) | 可复用工作流(`workflow_call`) |
| `scripts/remote-check.sh`(新) | TC-10 的载体:对远端测试库与测试桶跑迁移、发布、读回比对、回滚、重复发布并清理;全部输出经一道替换,不含任何标识 |
| `compile/assets.ts`、`test/assets.test.ts` | 停车场:svg「指向外部的引用」只在标签文本与样式上下文里找;补「文字不算」「属性与样式仍被拒」两组用例 |
| `.prettierignore`(新) | 停车场:排除 `test/fixtures/` |
| `AGENTS.md` | 停车场三处:目录约定表补 `bundle/`;MDX 解析库改为实际使用的 unified + remark-parse / remark-mdx / remark-gfm;「存储写入」改为 R2 也走 REST 对象接口 |
| `package.json`、`tsconfig.json` | lint / format 的文件范围与类型检查纳入 `publish/`。没有新增依赖,`pnpm-lock.yaml` 未变 |
| `test/cloudflare-fake.ts`(新) | 测试替身:D1 查询接口与 R2 对象接口的请求 / 响应形状,背后是本地 D1 与内存对象表;可按请求注入「拒绝 / 网络错误 / 已提交而响应丢失」;逐请求放行的 `Paced`;快照与断言辅助 |
| `test/d1.ts` | `openTestDb` 增加空库选项与 `transaction`(一个事务里执行多条语句) |
| `test/publish-fixture.ts`(新) | 样本版本包 A 与改过正文的 B |
| `test/migrate.test.ts`、`publish.test.ts`、`publish-resume.test.ts`、`publish-idempotent.test.ts`、`publish-conflict.test.ts`、`publish-batching.test.ts`、`rollback.test.ts`、`publish-errors.test.ts`(新) | TC-02 ~ TC-09 |
| `docs/architecture/publishing.md` | 由「契约」补成「契约 + 已实现的命令」:发布步骤、分批、请求结果三种情况、原因码、并发、回滚、迁移、失败语义、已验证范围 |
| `docs/architecture/usage.md` | 三个发布命令的用法;可复用工作流的调用示例、输入与所需密钥的名称;远端检查脚本 |
| `docs/architecture/pipeline.md`、`docs/architecture/README.md` | svg 规则的表述;进度表与导航 |
| `docs/decisions/0005-rest-batched-idempotent-publish.md`(新)、`docs/decisions/README.md`、`CHANGELOG.md` | 决策 0005 与索引;变更记录 |

## plan 评审 minor 与建议交接

| 来源 | 内容 | 处置 |
|---|---|---|
| plan/01/R-03 | minor:ready 快捷路径没有限定其资源核对结果所属的目标桶。 | 已在 plan 修订中解决(§2:不论版本行状态每一步都执行,资源与清单按「本次指定的桶」核对);本轮实现照此,并由 TC-06「同一个已就绪的版本换一个空桶再发布」验证 |
| plan/01/A-01 | 建议:写明如何取得被调用工作流自身的仓库和精确引用,以及所需权限。 | 已在 plan 修订中解决(§5:由调用方传 `pipeline-ref`,文档写明须与 `uses:` 一致;本仓公开,不需额外权限)。本轮实现:工作流用 `inputs.pipeline-ref` 检出本仓,`usage.md` 写明两处必须一致。仓库名的写法见下文「需要用户知悉的补定取值」 |
| plan/01/A-02 | 建议:明确冲突保护从读取指针时开始。 | 已在 plan 修订中解决(§2 入口读一次指针并记下);本轮实现照此,由 TC-06 两种时机的冲突验证 |
| plan/01/A-03 | 建议:增加同版本发布的交错执行,以及「服务端已提交、响应丢失」的故障注入。 | 已在 plan 修订中解决(TC-04、TC-06 已含);本轮实现:替身区分「不执行直接失败」与「执行后丢响应」,`Paced` 按请求交错 |
| plan/02/A-01 | 建议:把 writing 原子条件明确限定为八张带 release_id 的表;objects 与版本行自身不带。 | 本轮实现处理(采纳):`batchInsertSql` 只对 `RELEASE_SCOPED_TABLES` 生成带条件的语句,`objects` 不带;版本行用单独的 `INSERT_RELEASE_SQL`,对 `releases` 调用 `batchInsertSql` 在类型上就不允许。`test/publish.test.ts` 逐个请求断言了这一点;文档与决策 0005 同样写明 |
| plan/02/A-02 | 建议:写入阶段重试耗尽只报告失败步骤,未经回读不推断版本状态。 | 本轮实现处理(采纳):`incomplete` 的说明只有「这一步没有完成,重跑同一条命令可继续」,不提版本或指针的状态;`test/publish-errors.test.ts` 断言输出不含「未就绪」「指针」字样。`publishing.md` 的表述同步改为此口径 |

## 修复对照

第 1 轮,不适用。

| 评审问题编号 | 严重度 | 修复方式 |
|---|---|---|
| — | — | — |

## 评审建议处置

第 1 轮,不适用(无上一轮实现评审)。

| 编号 | 处置 | 理由 |
|---|---|---|
| — | — | 无 |

## 测试结果

A 档用例的留证命令:TC-02 ~ TC-09 与 TC-11 为 `pnpm exec vitest run <测试文件> --reporter=verbose`(即 plan 的
`vitest run <测试文件>`,加详细报告器以便证据里逐条列出断言名与每个场景的命令和退出码);TC-01、TC-10、TC-12 与 plan 原文相同。
TC-10 的命令行是不带任何标识的 `bash scripts/remote-check.sh`,凭据与库名、桶名在留证前导出为环境变量;
留证后已检查证据文件:没有 32 位十六进制或 UUID 形的标识,没有库名 / 桶名,也没有令牌或账户标识的任何 8 字符片段。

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
| TC-12 | A | pass | TC-12.log |
| TC-13 | B | pass | 触发方式为 `workflow_call`:`.github/workflows/publish.yml:6`;§5 的六个输入:`pipeline-ref` `.github/workflows/publish.yml:8`、`channels` `:12`、`database` `:16`、`bucket` `:20`、`content-path` `:24`、`activate` `:29`;两项密钥:`.github/workflows/publish.yml:35`、`:38`;检出本仓用的是调用方传入的工作流引用:`.github/workflows/publish.yml:68`(`ref: ${{ inputs.pipeline-ref }}`);按锁文件安装:`.github/workflows/publish.yml:85`(`pnpm install --frozen-lockfile`,在检出的管线目录里执行);对目标库设了不取消的并发组:`.github/workflows/publish.yml:46-48`(`group` 含 `inputs.database`,`cancel-in-progress: false`);不含使用方取值:库、桶、频道、内容路径、密钥全部来自 `inputs` / `secrets`(`:92-93`、`:100-105`),文件里唯一写死的仓库名是本仓自己(`:67`) |

各用例实际覆盖的要点(证据里可逐条对上):

- TC-02:空库首次(表、索引、记录);第二次没有写请求;失败的迁移不留部分结构与记录、退出 1;已提交而响应丢失时下一个请求是查记录表、迁移请求只发了 1 次;另加「请求没到达服务端 → 查不到记录才重试」。
- TC-03:退出 0;各表行数 = `expected`;版本行 `ready`;指针指向该版本、`previous_release` 为空;按指针读回一页的元数据、正文对象与一个资源;库里每张表每一行与版本包逐列一致;R2 上资源与清单的字节一致。
- TC-04:五个位置 ×(确定失败后重跑 / 已提交而响应丢失)共 10 个场景,每批 1 行以制造「中途」;每个场景最终的库与桶都与一次成功发布的快照逐行逐对象相等。另有两条经命令行入口的场景。
- TC-05:同一个包三次,第二、三次指针三列不变且没有任何上传;A → B → 重复 B,`previous_release` 仍是 A。
- TC-06:写入阶段与激活前一刻两种时机的冲突(另加首次激活被抢先);按请求严格交替的同包并发;一方在另一方就绪并激活后才写完;就绪后迟到的批量写入影响 0 行;换空桶再发布;激活已提交而响应丢失且回读失败 → `outcome-unknown`,重跑报告「已是当前版本」;改一个字节的包零请求被拒;`--no-activate`。
- TC-07:5000 个条目切成 3 批;1.5 MB 的行与 1.2 MB 的正文对象按字节切批;每个请求的 JSON 参数 ≤ 1 MB、≤ 2000 行、绑定参数 ≤ 100。
- TC-08:不带 `--to` 回滚到 A;再回滚同一目标(`--to A`)退出 0 且指针三列不变;`writing` 的版本、别的频道的版本、不存在的版本、从未激活过的频道都退出 1 且指针不变。
- TC-09:缺令牌 / 缺账户退出 2 且零请求;401 退出 1、不重试、输出不含令牌;连续 503 共发 5 次后退出 1 并指出步骤;一次 429 后成功。
- TC-10:见下节。
- TC-11:`<text>`、`<title>`、`<desc>`、`<tspan>` 里的 `url(x)` / `href=x` 字样通过;属性与样式里的外部 `href`、`url(…)` 仍被拒。
- TC-12:`pnpm test` 34 个文件、1073 条用例全部通过;`check-schemas.sh` 无漂移;`smoke-consumer.sh` 全部断言成立。

### TC-10 在远端实际跑到的步骤与耗时

全部 10 步都跑到并通过,共 261 秒(证据 TC-10.log):构建 A、B(2 秒)→ 预清理 → `migrate` 两次(第二次「新应用 0 个」)并核对 12 张表与迁移记录
→ 发布 A(8 个资源全部上传,整步约 84 秒,其中资源约 54 秒)→ 按指针读回并比对(行数、一页的元数据与正文对象、一个资源、清单)
→ 发布 B(资源 0 个上传)并再次读回比对 → `rollback`(指针回到 A,上一个版本为 B)→ 重复发布 B(指针回到 B,上一个版本为 A)
→ 再发布一次 B(「已是当前版本」,指针不变)→ 清掉测试数据并核对无残留。
远端测试库里保留了表结构(契约的十一张表与 `pipeline_migrations`),行、指针与桶里的对象都已删除。没有创建或删除任何 Cloudflare 资源。
正式留证之前另有两次调试试跑(输出只落到本机临时文件,不入库):第一次暴露了脚本自身比对方式的问题(按 JSON 文本比较,键顺序不同),
修正脚本后第二次通过;被测的命令行代码在两次之间没有改动。

## 与方案的偏差

| 编号 | 类型 | 内容 | 原因 | 处置 |
|---|---|---|---|---|
| D-01 | 替代 | plan §4 写「执行每个迁移之前先查记录表」;实现是运行开始时读一次全部记录,再逐个判断是否跳过(结果未知时仍按 plan 重查记录表) | 一次运行内只有本进程在写记录表,读一次与逐个读结果相同,少发请求;「全部已应用时不发任何写请求」「响应丢失时先重查」两条行为不变 | 如实记录;不触及写入协议与命令接口 |
| D-02 | 替代 | plan §2 的重试耗尽分两种说法(写入类 `incomplete` / 就绪与激活回读);实现对「就绪或激活的请求结果未知,但回读成功且显示尚未生效」这一 plan 未单列的情形报 `incomplete`(可重跑),而不是 `not-ready` 或 `conflict` | 这时既不是条件不满足也不是被别人抢先,只是这一步没做完;按「能核定就按核定的结果报告」处理 | 如实记录 |
| D-03 | 收窄 | plan 改动范围列了 `migrations/0002_*.sql`、`pnpm-lock.yaml`、`contract/storage.ts`,实际都没有改动 | 迁移记录表由 `migrate` 命令自己建(`CREATE TABLE IF NOT EXISTS`),不需要新的迁移文件;没有新增依赖;路径常量够用 | 如实记录 |

没有追加类偏差。实现中想加而不在范围内的事项都在停车场。

### 需要用户知悉的补定取值(plan 没有写明,由实现补定)

| 事项 | 取值 |
|---|---|
| 结果未知时的重试 | 首次之外再试 4 次(共 5 次),每次之前等待 0.5、1、2、4 秒;单个请求超时 60 秒 |
| 分批上限 | 每批 ≤ 2000 行、JSON 文本 ≤ 1 000 000 字节(按 UTF-8 计);单行就超限时独占一批 |
| 原因码清单 | `bundle-invalid`、`rejected`、`incomplete`、`verify-failed`、`not-ready`、`conflict`、`outcome-unknown`、`no-pointer`、`no-target`、`target-invalid`、`migration-failed`(plan 只点名了 `incomplete` 与 `outcome-unknown`) |
| 迁移记录表 | 表名 `pipeline_migrations`,两列 `name`(主键)、`applied_at`;迁移文件名须形如 `0001_init.sql`(四位数字、下划线、小写字母数字) |
| 工作流输入的写法 | `channels` 是空格分隔的字符串;`database` 是库标识;`activate` 是布尔;`content-path` 默认 `.`;并发组名 `content-publish-<database>`;任务超时 60 分钟;提交号取 `github.sha` |
| 工作流里的仓库名 | 「检出管线」一步把**本仓自己的** `owner/仓库名` 写死在工作流文件里(可复用工作流在运行时拿不到自己所在的仓库,plan §5 只定了引用由 `pipeline-ref` 传入,没有定仓库名怎么来)。它不是使用方的取值,但会让 GitHub 账户名出现在这个公开仓的文件里;若不希望如此,可改成再加一个输入由调用方传入——那是工作流接口的变化,需要用户裁决 |
| 远端检查脚本的环境变量 | `REMOTE_CHECK_DATABASE`(库名或库标识)、`REMOTE_CHECK_BUCKET` |
| 2xx 但响应体无法解析 | 按「结果未知」处理 |
| 上传后读回大小不符 | 退出 1、原因码 `verify-failed`,不重试 |

## 停车场

| 事项 | 说明 |
|---|---|
| `AGENTS.md` 目录约定里另外两处过时表述 | 目录表上方的「(`publish/` 与可复用工作流尚未实现)」与 `publish/` 一行里的「清理」(清理尚未实现、迁移执行未列出)。plan 只授权改三处,这两处没有动 |
| `docs/architecture/overview.md` 与根 `README.md` 的进度表述 | 两处仍写「发布 / 可复用工作流尚未实现」。plan 的回写清单没有列这两个文件(清单里的 `README.md` 按 `docs/architecture/README.md` 理解),没有动 |
| `scripts/smoke-consumer.sh` 的「包里不该有的目录」检查没有包含 `publish/` | 该脚本不在本任务范围;目前 `package.json` 的 `files` 本来就不含 `publish/` 源码,检查只是少一道保险 |
| 资源并行上传 | 远端实测首次发布 8 个资源约 54 秒(每个资源 GET + PUT + GET);plan 已声明本任务不做 |
| 资源核对只比大小 | 按 plan 实现(资源内容寻址,同键同内容);若要防「同键但内容被改」,可在 GET 时比对摘要 |
| 可复用工作流的实际运行 | 只做了静态核对(TC-13);要在内容仓接入时由另一个仓库调用一次才能验证 |
| 清理旧版本 | plan 的非目标;每次发布都会多一版数据 |
| `--database` 接受库名 | 目前命令行只接受库标识(plan §1);远端检查脚本自己把库名解析成标识。若希望命令行也接受库名,需要多一次列库请求 |
