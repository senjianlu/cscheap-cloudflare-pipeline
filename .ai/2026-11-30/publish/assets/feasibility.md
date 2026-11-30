# 发布任务的可行性实测(2026-11-30)

对象:一个新建的测试用 D1 库与 R2 桶(均在亚太),经 Cloudflare REST API、用 API 令牌访问。库与桶的标识不记录在此。

## D1 查询接口(`POST …/d1/database/<id>/query`)

| 实测 | 结果 |
|---|---|
| 单语句 + `params` | 成功;返回 `meta.changes`、`meta.rows_written`、`meta.rows_read` |
| 一个 `sql` 里用分号分隔两条语句,都合法 | 成功,返回两个结果 |
| 同上,第二条违反主键 | 整个请求失败;第一条的插入**被回滚** |
| 请求体用 `{"batch":[{sql,params},…]}`,都合法 | 成功,返回两个结果 |
| 同上,第二条违反主键 | 整个请求失败;第一条的插入**被回滚** |
| 一条语句 101 个绑定参数 | 失败:`too many SQL variables` |
| `INSERT … SELECT … FROM json_each(?)`,一个参数装 5000 行(约 1 MB) | 成功,`changes = 5000`,约 2.7 秒 |
| 同上,参数约 2 MB | 成功 |
| `INSERT OR IGNORE` 重复主键 | 成功,`changes = 0` |
| 带 `WHERE NOT EXISTS` 的条件插入:首次 / 重复 | `changes` 为 1 / 0 |
| 带旧值条件的 `UPDATE`:旧值正确 / 错误 | `changes` 为 1 / 0 |

每个请求从测试机发起约 1.1 秒。带主键的表每插入一行,`rows_written` 计 2。

## R2 对象接口(`…/r2/buckets/<桶>/objects/<键>`)

| 实测 | 结果 |
|---|---|
| `PUT` 小对象 | 200 |
| `GET` 已存在 / 不存在 | 200 并返回字节 / 404 |
| `HEAD` | **405,不支持** |
| `DELETE` | 200 |

结论:写入可以按「一个请求一个事务」分批;行数据用 `json_each` 单参数批量写入可绕开 100 个参数的上限;
条件语句的 `changes` 足以判定激活结果;R2 的存在性核对不能用 `HEAD`。
