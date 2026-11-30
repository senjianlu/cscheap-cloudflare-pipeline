# 架构总览

本目录组织:

| 文档 | 内容 |
|---|---|
| `README.md`(本文) | 目录地图 + 系统形态 |
| [`overview.md`](overview.md) | 定位、角色、契约的组成、一次发布的数据流 |
| [`contract.md`](contract.md) | 契约全文:`site.json`、信封、类型注册表、正文 AST、D1 表、R2 路径、体积上限、版本演进、版本包;逐条标注出处 |
| [`pipeline.md`](pipeline.md) | 校验规则、编译规则、版本包的构建;命令行的用法与退出码 |
| [`publishing.md`](publishing.md) | 发布:写序、就绪、激活、切换、回滚的契约,以及 `migrate`、`publish`、`rollback` 三个命令怎样执行它们;分批、重试、原因码、并发与失败语义 |
| [`usage.md`](usage.md) | 内容仓与读取端如何引用契约、运行命令行、调用可复用工作流(输入与所需密钥的名称)、`site.json` 示例 |

> `README.md` 始终只做汇总和导航,不要重新膨胀成单页大文档。

## 系统形态

单一可分发单元、扁平根布局:一个只在 CI 与本地运行的 Node 命令行,加一份契约库与可复用 GitHub 工作流;
不部署任何服务。

```
内容仓(Git:MDX + JSON)──按 tag 调用可复用工作流──► 本仓命令行
                                                        │ 校验 → 编译为 AST → 版本包 → 写入 → 切指针
                                                        ▼
                                              Cloudflare D1 + R2
                                                        ▲ 只读,钉同一版本的契约类型
                                                     渲染端
```

当前进度:

| 部分 | 状态 |
|---|---|
| 内容契约 v1(`contract/`、`schemas/`、`migrations/`、`templates/`) | 已实现 |
| 校验与编译的命令行(`validate`、`build`),产出版本包(`validate/`、`compile/`、`bundle/`、`cli.ts`) | 已实现 |
| 发布(迁移、写入 D1 / R2、切换指针)与回滚的命令行(`publish/`),可复用工作流(`.github/workflows/publish.yml`) | 已实现(工作流尚未被内容仓实际调用过) |
| 清理旧版本 | 尚未实现 |
| 从接口描述生成页面(`generated` 类型) | 尚未实现 |

## 回写规则

- README 只维护目录地图、系统形态和跨主题入口。
- 某一主题超过本页简述体量时,在同目录新增或更新对应文件,再把入口写回上方表格。
- 影响原因与取舍的长期决策写入 `../decisions/`;当前形态与运行规则写入本目录。
