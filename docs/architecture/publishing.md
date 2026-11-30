# 发布:写序、就绪、激活、回滚,以及执行它们的命令

> **状态**:契约(写入顺序、就绪条件、指针切换与回滚的规则,及其 SQL,在 `contract/release.ts`)与执行它们的命令
> (`migrate`、`publish`、`rollback`,在 `publish/`)、可复用工作流(`.github/workflows/publish.yml`)都已实现,
> 主路径已在真实的 D1 / R2 上验证。**清理旧版本尚未实现。**发布的输入是 `build` 产出的**版本包**(见下节),
> 校验与编译见 [pipeline.md](pipeline.md);命令的用法与工作流的接入见 [usage.md](usage.md)。

目标:发布是整版原子的。任何一步失败,都不得留下「指针指向不完整版本」的状态;同一提交重复发布结果相同;
中断后重跑不产生重复行或孤儿指针。表结构见 [contract.md §4](contract.md)。

## 发布的输入:版本包

发布方不读内容仓,只读 `build` 写出的版本包目录(形状见 [contract.md §10](contract.md))。分工:

| 数据 | 谁负责 |
|---|---|
| 八张带 `release_id` 的表的行(包内省略该列)、页对象、定稿后的资源、`expected`、`site` 快照、`releaseId` | 构建方(在包里) |
| 各行的 `release_id` 列 | 发布方写入时统一补上(`withReleaseId`) |
| `objects` 表的行 | 发布方根据包里 `objects/` 下的文件写入:摘要 = 文件名,`size` = 字节数,`kind` = `page` |
| `releases` 行的 `created_at`、`status`、`assets_verified` | 发布方 |
| 整张 `channel_pointers` | 发布方 |
| R2 上的清单文件 | 发布方;内容即包里的 `release.json` |

发布方读包时**必须先核对**每个文件的摘要与 `releaseId`(`verifyBundle`),不符即拒绝,不得写入任何数据。
`created_at` 与 `activated_at` 用规范化的 UTC 时间(小数固定九位),行 schema 只接受这种写法。

## 写序

1. **资源定稿**(在生成正文 AST 之前,由 `build` 完成)。对每个被引用的仓内资源,先做该类型要求的处理
   (目前对 svg 只检查不改写),再对**处理后的字节**计算 sha256,得到最终路径;正文 AST 与图标引用的是这个最终路径。
   之后不得再改动资源字节或 AST 中的资源引用,因此页对象的摘要与体积在此之后是确定的。
   唯一入口:`finalizeAsset(资源, 处理函数?)`。
2. **写入**(发布方,输入是版本包),顺序固定:
   1. R2 上传资源,逐个核对存在与大小;
   2. `objects`(同一摘要已存在则跳过:`INSERT_OBJECT_SQL`);
   3. `releases` 一行:`status = 'writing'`、`assets_verified = 0`,带 `expected` 与 `site` 快照;
   4. 带新 `release_id` 的各表行(含 `release_assets`);
   5. R2 写入版本清单(`manifestKey`);
   6. `release_assets` 中的全部资源与清单都核对无误后,把 `assets_verified` 置为 1(`MARK_ASSETS_VERIFIED_SQL`)。
3. **就绪**(`MARK_READY_SQL`,一条带条件的更新)。同时满足三项才把 `status` 改为 `ready`:
   - 各表该 `release_id` 的实际行数与 `expected` 相符,被引用的不同正文对象数与 `expected.objects` 相符;
   - `entry_locales` 引用的每个 `object_sha256` 在 `objects` 中存在;
   - `assets_verified = 1`。

   影响 1 行即已就绪;影响 0 行表示条件不满足(或早已就绪)。`ready` 之后该版本的全部行不可变;
   `assets_verified` 置位与 `writing → ready` 是版本行仅有的两次更新。

## 激活与切换

4. **首次激活**(该来源该频道还没有指针行):`ACTIVATE_FIRST_SQL`,带条件的插入——仅当目标版本存在、
   `status = 'ready'`、`source` 与 `channel` 与指针一致、且指针行仍不存在时插入,`previous_release` 为空。
5. **切换**:`SWITCH_POINTER_SQL`,带条件的单条更新——除第 4 步对目标版本的三个条件外,还要求 `current_release`
   等于写入前读到的值,且**不等于目标版本**;成立则 `previous_release` 取旧的 `current_release`。
6. **结果判定**(`judgeActivation`:语句影响的行数 + 回读到的指针):

   | 影响行数 | 回读到的 `current_release` | 结论 |
   |---|---|---|
   | 1 | 目标 | 已切换 |
   | 0 | 目标 | **已是当前版本**:幂等成功,`previous_release` 与 `activated_at` 不变 |
   | 其余 | — | 冲突(旧值已变)或目标不合格(不存在、仍为 `writing`、归属不符);指针不变 |

7. **回滚**:与切换是同一条语句(`ROLLBACK_POINTER_SQL`),目标取某个仍为 `ready` 且同来源同频道的版本;
   对已是当前版本的目标同样判为幂等成功。回滚只改指针。
8. **读取**:每个请求先取指针(`READ_POINTER_SQL`),其后所有查询显式带 `release_id`。

频道指针是发布完成后唯一会被改写的行。

## 语句与参数

所有语句用编号占位符绑定参数,不拼接字符串。

| 常量 | 参数 |
|---|---|
| `insertSql(表)` + `rowParams(表, 行)` | 按 `TABLES[表].columns` 的顺序;对象与数组序列化为 JSON 文本 |
| `INSERT_OBJECT_SQL` | 同 `insertSql('objects')`,摘要已存在时不做任何事 |
| `INSERT_RELEASE_SQL` | 同 `insertSql('releases')`,该 `release_id` 已存在时不做任何事 |
| `batchInsertSql(表)` + `batchRowValues(表, 行)` | `?1` 行的 JSON 数组(每行是按 `batchColumns(表)` 排列的值数组);带 `release_id` 的表另有 `?2` release_id,并带「版本仍为 `writing`」的条件 |
| `READ_RELEASE_SQL`、`COUNT_RELEASE_ROWS_SQL` | `?1` release_id |
| `MARK_ASSETS_VERIFIED_SQL` | `?1` release_id |
| `MARK_READY_SQL` | `?1` release_id |
| `READ_POINTER_SQL` | `?1` source,`?2` channel |
| `ACTIVATE_FIRST_SQL` | `?1` 目标 release_id,`?2` source,`?3` channel,`?4` 激活时间 |
| `SWITCH_POINTER_SQL` / `ROLLBACK_POINTER_SQL` | `?1` 目标 release_id,`?2` source,`?3` channel,`?4` 写入前读到的 `current_release`,`?5` 激活时间 |

每张表至多 11 列,整行插入的绑定参数远低于 D1 每条语句 100 个的上限;发布命令的批量写入把行装进一个 JSON 参数,
分批规则见下文「发布命令怎样执行写序」。

## 输入到行的映射

各表的行由 `contract/release.ts` 的映射函数从输入生成(对照表见 [contract.md §1.5](contract.md))。其中时间列有一条
必须遵守的规则(项目约定):

- `entries.published_at`、`entries.updated_at` 写入**规范化的 UTC 时间**——小数部分固定九位,例如输入
  `2026-01-01T00:00:00Z` 写成 `2026-01-01T00:00:00.000000000Z`,输入 `…00.5Z` 写成 `…00.500000000Z`(`normalizeUtc`)。
  这两列是 TEXT 并建有按 `published_at DESC` 的索引;输入允许不同的小数位数,原样写入时文本顺序与时间顺序不一致
  (倒序时 `…00Z` 会排在更晚的 `…00.5Z` 前面),规范化后定宽,文本顺序即时间顺序。
- `publishedAt` 缺省时取 `workflow` 中首次进入 `published` 的时间,同样规范化;两者都没有则为 NULL。
- 发布器不得绕过 `toEntryRow` 自行拼时间;`EntryRow` 的 schema 只接受规范化后的写法。

## 发布命令怎样执行写序

`publish <版本包目录> --database <库> --bucket <桶> [--no-activate]`(实现在 `publish/publish.ts`;取舍见
[decisions/0005](../decisions/0005-rest-batched-idempotent-publish.md))。

**入口**做三件事:用 `verifyBundle` 核对版本包,不通过即退出 1,不发任何请求;读一次指针,**记下此刻的
`current_release`**——激活时的冲突判定以它为准,所以从本次发布开始之后别的发布改了指针,本次就会得到冲突;
读目标库里该 `releaseId` 的版本行。

**写入全部是幂等补齐,没有删除。**同一个 `releaseId` 的每一行由版本包唯一确定,所以:

- 行数据一律按主键 `INSERT OR IGNORE`:已有的行不动,缺的补上。
- **八张带 `release_id` 的表**的每一批插入,都在**同一条语句里**带上「该版本行存在且 `status = 'writing'`」的条件
  (`batchInsertSql`:`INSERT OR IGNORE … SELECT … FROM json_each(?1) WHERE EXISTS (…)`),由数据库原子判定:
  版本一旦 `ready`,任何迟到的写入都影响 0 行。`ready` 之后不可变的约定由此保证,不依赖客户端的先读后写。
  `objects` 的写入不带这个条件(它在版本行之前写入,且跨版本共享);版本行自身用 `INSERT_RELEASE_SQL`,也不带。
- 一批影响 0 行不算错(行已存在,或版本已就绪);是否写齐由就绪时的计数核对判定。

**不论版本行处于什么状态,下面每一步都执行**,已完成的部分只是被确认一遍:

| 步骤(日志里的名字) | 做什么 |
|---|---|
| 资源 | 对每个资源先 `GET` 本次指定桶里的目标键:已存在且大小相符则跳过;否则上传,再 `GET` 核对大小。版本已 `ready` 也做,所以换一个桶再发布时文件会被补齐 |
| 正文对象 | 按批写入 `objects` |
| 版本行 | `INSERT OR IGNORE`(`writing`、`assets_verified = 0`、`expected`、`site` 快照、创建时间) |
| 表 `<表名>` | 八张表逐表按批补齐 |
| 清单 | 本次指定桶的清单路径不存在或大小不符时,写入包里的 `release.json` 并读回核对 |
| 资源已核对 | `MARK_ASSETS_VERIFIED_SQL`(已是 1 则空操作) |
| 就绪 | 执行 `MARK_READY_SQL`,然后**回读版本行**:为 `ready` 即成功(不论是本次还是别的进程置的);仍为 `writing` 则失败,报出各表实际行数与 `expected` 的差异 |
| 激活 | 没有指针行则首次激活,否则以**入口记下的旧值**做条件切换;然后**回读指针**,用 `judgeActivation` 判定:已切换与已是当前版本都算成功;冲突退出 1,指针保持别人写入的值,不重试。`--no-activate` 跳过这一步 |

**分批**:D1 的查询接口一个请求就是一个事务。行数据装进一个 JSON 参数(`[[列值…], …]`),每批不超过 2000 行、
JSON 文本不超过 1 MB(`BATCH_LIMITS`);每条语句只有 1–2 个绑定参数,与表的列数无关。

**R2** 走 Cloudflare REST 的对象接口(`GET` / `PUT`)。该接口不支持 `HEAD`,存在性与大小都靠 `GET` 核对。

### 请求结果的三种情况

| 情况 | 判据 | 处理 |
|---|---|---|
| 确定成功 | 2xx(D1 还要求 `success: true`) | 继续 |
| 确定被拒 | 4xx(429 除外),或 2xx 而 `success: false` | 不重试,退出 1,说明停在哪一步 |
| 结果未知 | 网络错误、超时(单个请求 60 秒)、5xx、429;收到响应头之后响应体中途断开,或 2xx 的响应体不是预期的形状 | 服务端可能已经提交。所有写请求都是幂等的,直接重放:首次之外再试 4 次,间隔 0.5、1、2、4 秒 |

重试用尽之后:

- **写入类步骤**退出 1、原因码 `incomplete`。它只说明**这一步没有完成**,不推断版本或指针的状态(重发一个已就绪的版本、
  或同一个版本并发发布时,版本可能早已就绪甚至已激活)。重跑同一条命令即可继续。
- **就绪与激活**两步先回读版本行或指针来核定实际结果,能核定就按核定的结果报告成功或失败;连回读也失败时退出 1、
  原因码 `outcome-unknown`,明确说明「是否已就绪 / 指针是否已切换无法确认」,不声称指针未动。

失败时不做任何回退操作。

### 原因码

失败时命令向标准错误输出一行:`失败:原因码 <码>,停在步骤「<步骤>」:<说明>`,并以 1 退出。

| 原因码 | 含义 |
|---|---|
| `bundle-invalid` | 版本包没有通过 `verifyBundle`;没有发出任何请求 |
| `rejected` | 接口确定拒绝了请求(如令牌无效、语句被拒) |
| `incomplete` | 某一步在重试用尽后仍未完成;重跑即可继续 |
| `verify-failed` | 上传后读回的对象大小与版本包不符 |
| `not-ready` | 就绪条件不满足(附各表实际行数与 `expected` 的差异) |
| `conflict` | 指针在本次发布或回滚开始之后被改动,本次没有切换 |
| `outcome-unknown` | 就绪或切换的结果未知,且回读也失败 |
| `no-pointer`、`no-target`、`target-invalid` | 回滚:该频道从未激活过;没有上一个版本且未给 `--to`;目标不存在、未就绪或归属不符 |
| `migration-failed` | 迁移被数据库拒绝 |

日志只含步骤名、计数、耗时与原因码;账户标识与令牌只从环境变量读取,不进日志与错误信息。

### 并发

- **同一个版本包并发发布**:安全。双方都只补缺行,谁先谁后结果相同;一方已就绪并激活后,另一方迟到的写入影响 0 行,
  它回读到 `ready` 与「已是当前版本」,同样以成功结束。
- **不同版本包并发发布**:各写各的 `release_id`,互不影响;激活以各自入口读到的指针为旧值,先完成切换的成功,
  另一个得到 `conflict` 并退出 1(它的版本已就绪,可重新发布或用 `rollback --to` 指向它)。不加额外的锁;
  可复用工作流另对同一个目标库设了并发组,使同一目标的发布排队执行。

## 回滚命令

`rollback --database <库> --source <来源> --channel <频道> [--to <releaseId>]`:读指针 → 确定目标(`--to`,
否则取指针的 `previous_release`)→ 执行回滚语句(旧值取刚读到的 `current_release`)→ 回读指针并用 `judgeActivation` 判定。
只改指针,不删任何数据;对已是当前版本的目标判为成功,指针三列不变。目标必须是同来源同频道且已就绪的版本,
否则退出 1、指针不变。切换结果未知时的处理与发布的激活一步相同,但**恢复指引不同**:不带 `--to` 的回滚每次运行都重新取指针的
`previous_release`,切换若其实已经生效,重跑它会把刚撤下的版本再激活回来。所以目标一经解析,失败信息里给出的都是带显式
目标的命令(`rollback … --to <本次解析出的 releaseId>`);按它重跑是幂等的。`publish` 的指引是用同一个版本包重跑,目标不变。

## 迁移命令

`migrate --database <库>`:把 `migrations/` 里尚未应用的 SQL 文件按文件名顺序应用到目标库。

- 已应用的文件记在库内的迁移记录表 `pipeline_migrations`(`MIGRATIONS_TABLE`;只有文件名与应用时间两列)。
  这张表由本命令创建,不属于内容契约的十一张表,读取端不使用它。
- 每个迁移文件与它的记录写入放在**同一个请求**(一个事务)里:要么都生效,要么都不生效。
- 执行每个迁移之前先查记录表,已有记录就跳过;全部已应用时不发任何写请求。
- 迁移请求结果未知时**不重放**(建表语句不能重复执行),而是先重查记录表:有记录说明已提交,继续下一个;
  没有记录才再试。确定被拒则退出 1(原因码 `migration-failed`),不留下部分结构与记录。
- 迁移文件名形如 `0001_init.sql`,一经发布不再修改。

## 失败语义

| 中断位置 | 留下的状态 | 重跑 |
|---|---|---|
| 写入途中(含 CI 被取消) | 一个 `writing` 的版本(或还没有版本行),指针未动;读取端看不到它 | 原样重跑同一条命令:已写入的部分被确认,缺的补上,然后就绪并激活 |
| 就绪条件不满足 | 版本保持 `writing`,不可被激活;命令报出行数差异 | 库里若有不属于该版本包的行(例如手工写入),需要人工处理;本命令不删行 |
| 切换时旧值已变 | 指针保持别人写入的值,判为冲突;本版本已就绪 | 重新发布(以新的指针为旧值),或 `rollback --to` 指向它 |
| 切换成功后重跑 | 指针不变,判为幂等成功 | 无需处理 |
| 就绪或切换的结果无法确认 | 未知(命令如实说明) | `publish`:用同一个版本包重跑,它会报告实际结果;`rollback`:按失败信息给出的带 `--to <本次解析出的 releaseId>` 的命令重跑,不要重跑不带 `--to` 的命令 |

被指针引用的版本受外键保护,不能被删除;清理的规则(保留多少个版本、何时回收不再被引用的 `objects` 与 R2 资源)
尚未定义,归清理任务。在此之前每次发布都会多一版数据。

## 已验证与未验证

- 已验证(本地 D1,miniflare;出站请求经测试替身):迁移可应用;表、列、索引与契约常量一致;就绪的三个条件各自生效;
  首次激活、目标不合格、旧值冲突、正确切换、重复激活、回滚与重复回滚;反向链接查询走索引;
  `publish` 的主路径与逐行读回;五个位置的中断与重跑(确定失败、响应丢失两类);重复发布的幂等;
  两种时机的激活冲突;同一版本包按请求交错的并发发布;换桶再发布;结果无法确认时的报告;5000 行与超过 1 MB 的分批;
  收到响应头之后响应体中途断开的重放(D1 写入、R2 GET、就绪、激活);默认回滚结果无法确认时带 `--to` 的恢复指引;
  `migrate` 的首次、重复、失败、响应丢失与响应体中断。
- 已验证(真实的 D1 与 R2,`scripts/remote-check.sh`):迁移、发布、按指针读回并比对、发布第二个版本、回滚、
  重复发布、清理测试数据。
- 未验证:可复用工作流在 GitHub 上被另一个仓库调用时的实际运行(放到内容仓接入时);真实接口上的故障注入;
  几百个资源、上万行的发布耗时。
