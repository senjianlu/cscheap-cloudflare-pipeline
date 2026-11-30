---
task: publish
round: 02
date: 2026-11-30
---

# 实现记录:第 02 轮

本轮只修 `review-round-01-fail.md` 的两个 major(R-01、R-02),并按测试缺口 T-01、T-02 补测试。没有改动与这两项无关的代码,
没有新增依赖,`pnpm-lock.yaml` 未变。plan.md 未改动。

## 本轮改动

| 文件 | 改动摘要 |
|---|---|
| `publish/client.ts` | R-02:`send` 的一次尝试 = 发请求 → **读完响应体** → 交给 `interpret` 解释,三步都在重试循环里。收到响应头之后响应体读取中断或超时(`arrayBuffer()` 抛错)、2xx 而响应体不是预期形状(`interpret` 返回 undefined)都按「结果未知」进入有限次重放;`interpret` 抛出的 `RejectedError` 不重试。`replay: false` 时只发一次,结果未知即抛 `UnknownOutcomeError`。D1 的响应解析与 R2 GET 的字节读取都改为在 `interpret` 里完成 |
| `publish/pointer.ts` | R-01:`movePointer` 增加必填的 `recovery`(恢复指引);两条 `outcome-unknown` 说明末尾附上调用方给的指引,不再写死「重跑同一条命令」 |
| `publish/rollback.ts` | R-01:目标一经解析就固定,恢复指引是带显式目标的命令 `rollback --database <同一个库> --source <来源> --channel <频道> --to <本次解析出的 releaseId>`,并说明不要重跑不带 `--to` 的命令;「切换结果未知、回读到指针未动」(`incomplete`)的指引同样带 `--to` |
| `publish/publish.ts` | R-01 的配套:激活一步传入的恢复指引是「用同一个版本包重跑 publish(目标仍是版本 <releaseId>)」(重跑 publish 的目标由包决定,意图不变) |
| `test/cloudflare-fake.ts` | T-02:新故障 `cut`——替身执行请求(服务端已提交),返回原本的状态码与响应头,响应体传出一半后断开 |
| `test/rollback.test.ts` | T-01:新增「结果无法确认时的恢复指引」4 条(见下文 TC-08) |
| `test/publish-errors.test.ts` | T-02:新增「响应体读取中断」6 条(见下文 TC-09) |
| `test/migrate.test.ts` | T-02:新增「迁移已提交、响应体中途断开:不重放迁移,先重查记录」1 条 |
| `test/publish-conflict.test.ts` | 激活结果无法确认的用例改为断言新的恢复指引(用同一个版本包重跑 publish,目标仍是 B) |
| `docs/architecture/publishing.md` | 「请求结果的三种情况」的结果未知判据补上响应体中途断开与 2xx 响应体形状不符;「回滚命令」一节写明恢复指引为何必须带 `--to`;「失败语义」表的「结果无法确认」一行分开写 `publish` 与 `rollback` 的重跑方式;「已验证」补响应体中断与回滚恢复指引两项 |
| `docs/decisions/0005-rest-batched-idempotent-publish.md` | 「请求结果分三种」的结果未知列表补「收到响应头之后响应体中途断开」 |

本轮由两位实现者接力完成(前一位因换模型中止,不是出了问题)。接手时逐项核对了上述代码与测试的改动:两项修复与对应测试
都已完整、正确;接手后补的只有文档两处——`publishing.md`「失败语义」表里「结果无法确认 → 重跑同一条命令」对回滚已不成立、
`publishing.md`「已验证」清单与决策 0005 的结果未知列表没有跟上 R-02——均为文档同步,没有改动被测代码与测试。

## plan 评审 minor 与建议交接

第 2 轮,不适用(已在第 1 轮记录中逐条处置)。

| 来源 | 内容 | 处置 |
|---|---|---|
| — | — | — |

## 修复对照

| 评审问题编号 | 严重度 | 修复方式 |
|---|---|---|
| R-01 | major | `movePointer` 不再自带「重跑同一条命令」,改由调用方传入恢复指引。`rollback` 在读指针、解析出目标后,把目标固定进指引:`rollback … --to <本次解析出的 releaseId>`,并明确不要重跑不带 `--to` 的命令(`publish/rollback.ts:38-53`);切换结果未知而回读到指针未动的 `incomplete` 同样给出带 `--to` 的命令(`publish/rollback.ts:58-63`)。`publish` 的指引是用同一个版本包重跑(`publish/publish.ts:348-349`)。测试:`test/rollback.test.ts`「rollback:结果无法确认时的恢复指引」;证据 `TC-08-r02.log`(另 `TC-06-r02.log` 覆盖 publish 侧的新指引) |
| R-02 | major | `send` 把响应体读取与解释纳入每一次尝试(`publish/client.ts:68-99`):响应体读取中断或超时、2xx 而响应体形状不符都按结果未知重放,重试用尽抛 `UnknownOutcomeError`,原有的「写入类报 `incomplete`、就绪与激活先回读核定」不变。迁移请求仍是 `replay: false`:只发一次,结果未知时由 `migrate` 先重查记录表(`publish/migrate.ts:93-108`,本轮未改)。测试:`test/publish-errors.test.ts`「响应体读取中断」、`test/migrate.test.ts`「迁移已提交、响应体中途断开」;证据 `TC-09-r02.log`、`TC-02-r02.log` |

## 评审建议处置

| 编号 | 处置 | 理由 |
|---|---|---|
| impl/01/T-01 | 采纳 | 正是 R-01 的回归测试:默认回滚已提交而回读失败(替身执行切换后丢响应,随后的回读一直网络错误)→ 退出 1、`outcome-unknown`,输出含 `--source example --channel production --to <A>`、不含「重跑同一条命令」、不含 B 的标识;按指引 `--to A` 重跑退出 0、「原本就指向」、指针三列不变。另加对照(此时重跑不带 `--to` 的命令会切回 B,说明提示不能那样写)、切换请求没到达服务端而回读也失败、切换结果未知而回读到指针未动三条。不新增 plan 范围外的文件或行为 |
| impl/01/T-02 | 采纳 | 正是 R-02 的回归测试:替身新增 `cut`(执行后返回 200 响应头、响应体传一半断开)。覆盖 D1 写入已提交而响应体中断一次 → 重放后退出 0、库与桶与一次成功的发布逐行逐对象相同;R2 GET 响应体中断一次 → 重试后成功、没有多余上传;写入步骤连续中断超过重试次数 → 退出 1、`incomplete`、停在「正文对象」、共发 5 次;就绪与激活请求连续中断 → 回读核定为成功;激活与回读都中断 → `outcome-unknown`,重跑报告「已是当前版本」;迁移请求响应体中断 → 不重放迁移、下一个请求是查记录表。「超时」与「中断」走同一个分支(`AbortSignal.timeout` 中止响应体读取时 `arrayBuffer()` 同样抛错),替身没有单独注入超时 |

## 测试结果

A 档用例的留证命令与第 1 轮相同(同编号旧证据文件头部的 `cmd:` 行)。本轮的 `r02` 证据都是在最后一次改动被测代码与测试之后
运行的(被测代码与测试最后修改于 12:15:04,`r02` 证据最早一份开始于 12:15:05);接手后只改了文档,不影响这些证据。
TC-12 的 `TC-12-r02.log` 是前一位实现者中止时被打断的记录(exit 143,没有跑完),不引用;本轮重跑为 `TC-12-r02b.log`。
TC-10 重跑一次:命令行是不带任何标识的 `bash scripts/remote-check.sh`,凭据与测试库、测试桶在留证前导出为环境变量;
留证后已检查证据文件,见下文。

| 编号 | 档位 | 结果 | 证据 |
|---|---|---|---|
| TC-01 | A | pass | TC-01-r02.log |
| TC-02 | A | pass | TC-02-r02.log |
| TC-03 | A | pass | TC-03-r02.log |
| TC-04 | A | pass | TC-04-r02.log |
| TC-05 | A | pass | TC-05-r02.log |
| TC-06 | A | pass | TC-06-r02.log |
| TC-07 | A | pass | TC-07-r02.log |
| TC-08 | A | pass | TC-08-r02.log |
| TC-09 | A | pass | TC-09-r02.log |
| TC-10 | A | pass | TC-10-r02.log |
| TC-11 | A | pass | TC-11-r02.log |
| TC-12 | A | pass | TC-12-r02b.log |
| TC-13 | B | pass | 本轮未改工作流文件,第 1 轮的行号已逐条核对仍然正确:触发方式为 `workflow_call`:`.github/workflows/publish.yml:6`;§5 的六个输入:`pipeline-ref` `.github/workflows/publish.yml:8`、`channels` `:12`、`database` `:16`、`bucket` `:20`、`content-path` `:24`、`activate` `:29`;两项密钥:`.github/workflows/publish.yml:35`、`:38`;检出本仓用的是调用方传入的工作流引用:`.github/workflows/publish.yml:68`(`ref: ${{ inputs.pipeline-ref }}`);按锁文件安装:`.github/workflows/publish.yml:85`(`pnpm install --frozen-lockfile`);对目标库设了不取消的并发组:`.github/workflows/publish.yml:46-48`(`group` 含 `inputs.database`,`cancel-in-progress: false`);不含使用方取值:库、桶、频道、密钥全部来自 `inputs` / `secrets`(`:92-93`、`:100-105`),文件里唯一写死的仓库名是本仓自己(`:67`,见下文「待用户确认」) |

各用例本轮新增的要点(证据里可逐条对上):

- TC-02(7 条):新增「迁移已提交、响应体中途断开:不重放迁移,先重查记录,退出 0」——迁移请求只发了 1 次,下一个请求是 `SELECT`,记录与表齐全。
- TC-06(11 条):激活结果无法确认时,输出含「用同一个版本包重跑 publish(目标仍是版本 <B>)」。
- TC-08(12 条):新增「rollback:结果无法确认时的恢复指引」4 条(内容见上文 impl/01/T-01)。
- TC-09(17 条):新增「响应体读取中断」6 条(内容见上文 impl/01/T-02)。
- TC-12:`pnpm test` 34 个文件、1084 条用例全部通过(第 1 轮 1073 条,本轮新增 11 条);`check-schemas.sh` 无漂移;`smoke-consumer.sh` 全部断言成立。
- 其余用例(TC-01、03、04、05、07、11)断言没有变化,在本轮代码上重跑通过。

### TC-10 在远端实际跑到的步骤与耗时

全部 10 步都跑到并通过,共 319 秒(证据 `TC-10-r02.log`,64 条 `ok` 断言,没有 `FAIL`):构建 A、B(约 6 秒)→ 预清理
→ `migrate` 两次并核对 12 张表与迁移记录(远端测试库保留着第 1 轮建出的表结构,两次都是「新应用 0 个」)
→ 发布 A(8 个资源全部上传,资源约 18 秒)→ 按指针读回并比对(行数、一页的元数据与正文对象、一个资源、清单)
→ 发布 B(资源 0 个上传)并再次读回比对 → `rollback`(不带 `--to`,指针回到 A,上一个版本为 B)
→ 重复发布 B(指针回到 B,上一个版本为 A)→ 再发布一次 B(「已是当前版本」,指针不变)→ 清掉测试数据并核对无残留。
本轮只操作环境变量指定的测试库与测试桶,没有创建或删除任何 Cloudflare 资源;结束时行、指针与桶里本次写入的对象都已删除,表结构保留。

留证后检查了证据文件:没有 32 位十六进制形或 UUID 形的标识,没有库名 / 桶名,也没有令牌或账户标识的任何 8 字符片段
(按片段逐一比对,只输出命中数,命中 0)。证据里出现的 64 位十六进制是样本版本包的 `releaseId`(内容摘要),不是资源标识。

## 与方案的偏差

| 编号 | 类型 | 内容 | 原因 | 处置 |
|---|---|---|---|---|
| — | — | 本轮无新增偏差 | — | 第 1 轮的 D-01 ~ D-03 不变 |

### 待用户确认

| 事项 | 现状与理由 |
|---|---|
| 可复用工作流「检出管线」一步写死本仓的 `owner/仓库名`(`.github/workflows/publish.yml:67`) | 本轮保持现状,由主代理决定:它是本公开仓自己的标识,不是使用方的取值,也不是私有信息;可复用工作流运行时拿不到自己所在的仓库,plan §5 只定了引用由 `pipeline-ref` 传入。若不希望 GitHub 账户名出现在文件里,替代做法是再加一个输入由调用方传入,那是工作流接口的变化。**最终是否保留,收尾汇报时交用户确认** |

## 停车场

第 1 轮记录的停车场条目不变,本轮没有新增。
