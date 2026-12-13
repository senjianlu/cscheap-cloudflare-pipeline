# t0017:栈规范迁出模板正文,改为顶层 skills/ 下独立版本的 Agent Skills

- 日期:2026-12-02
- 背景:模板本该只规范 AI 之间怎么协作,却把前端、后端、爬虫、Cloudflare Worker
  四套技术栈的选型、目录与测试约定也收了进来。代价在 1.6.0 时已经很具体:
  - 栈内容写在 AGENTS.md 里(318 行中「技术栈」一节约 220 行),而 AGENTS.md 是
    升级时"需人工合并"的文件——每改一次栈约定,所有下游仓都要手工合并。五个下游
    仓因此停在三个不同的模板版本,Worker 约定演化出四份各不相同的副本。
  - review-standards.md 的「技术栈评审关注点」每个仓都改过,而 `.ai-workflow/` 被
    归为"可整体替换";多个版本的升级指引都要提醒"先摘出再覆盖"。
  - `.claude/skills/rawf-stack-scrapy` 会被 Claude Code 自动发现,每个新建的下游仓
    都带着它,不用爬虫的项目还得专门删。
  - 模板的版本语义是"闸门兼容性"(t0008),栈约定的变化在这把标尺上没有位置。
  - 用户开始大量开发 Worker 项目,需要更明确的目录、RPC 与 API 规范;t0013 第 2 条
    把这些留给各项目自己写,结果三个 Worker 仓是三种 RPC 写法,规范无处安放。
- 决定:
  1. **栈规范放本仓顶层 `skills/`**,每个栈一个 Agent Skills 格式的目录
     (`stack-worker`、`stack-next`、`stack-fastapi`、`stack-scrapy`)。放顶层而不是
     `.claude/skills/`:Claude Code 只发现 `.claude/skills/`,Codex 只发现
     `.agents/skills/`,顶层目录不会被任何项目默认加载。命名用 `stack-` 前缀、不用
     `rawf-`,避开模板"可整体替换"的 `.claude/skills/rawf-*` 通配。这是一个新的顶级
     目录,仅存在于模板仓。
  2. **模板正文不再含栈内容**:AGENTS.md「技术栈」改为项目自有的占位小节(写本仓
     用什么栈、遵循哪份栈规范、偏离记在哪);「目录约定」只留仓库级的通用部分;
     `rawf-stack-scrapy` 删除。迁移是原样搬家,规范内容与 1.6.0 等价。
  3. **每个 skill 独立版本**:版本号记在 `SKILL.md` frontmatter 的
     `metadata.version`,变更记在该目录的 `CHANGELOG.md`;MAJOR = 已合规的存量仓变成
     不合规,MINOR = 只约束新代码的新增条款,PATCH = 措辞。推到 master 即生效,不打
     tag,与 `TEMPLATE-VERSION` 无关;模板的 CHANGELOG 不记录规范内容的变化。
  4. **经 skills CLI 装入下游并入库**:
     `npx skills add senjianlu/ai-workflow-template --skill <名>` 把规范拷到下游的
     `.agents/skills/<名>/`、建 `.claude/skills/<名>` 符号链接、写
     `skills-lock.json`,三样都入库。入库是因为评审者只读直审仓库,规范不在仓里它
     看不到;入库的副本同时是"本仓遵循规范哪一版"的锚点。`.agents/skills/` 与
     `skills-lock.json` 因此从"需人工合并"改归"项目自有"。
  5. **评审关注点有两个固定读取位置**,都是存在才读:
     `.agents/skills/*/review-focus.md`(栈规范 skill 自带)与 `docs/review-focus.md`
     (项目自有,可无)。review-standards.md 的同名小节只说明来源,不再含项目自改
     内容,`.ai-workflow/` 从此可以真正整体替换。plan 评审指令的"既有约定"加上已
     安装的栈规范 skill——栈约定搬出 AGENTS.md 后,不加就会从 plan 评审的视野里
     消失。文件名与读取位置是工作流一侧的约定,改它算模板变更;文件内容归各 skill
     与各项目。
  6. **今后栈层面的取舍记在各 skill 自己的 CHANGELOG**,不再新增 `t` 系列的栈决策。
     t0007(Scrapy)与 t0013(Worker)作为历史保留;t0013 第 3 条"不新建栈 skill"
     被本决策取代。
  7. **本仓修改 `skills/` 的流程**:Markdown 内容适用 CLAUDE.md 的"纯文档"例外
     (先声明,可不走 rawf),脚本走 rawf。口径写在 `skills/README.md`,不写进
     CLAUDE.md——后者会分发给下游,而下游没有这个目录(用户 2026-12-02 认可)。
  - 被否:
    - 另开一个规范仓——用户不想再多维护一个仓库,且工作流只有一人使用;将来要
      拆,把 `skills/` 整个搬走、下游改一下安装来源即可。
    - 与模板共用版本——栈约定的不兼容变更会让不用该栈的仓白白看到一次升级,标成
      兼容又掩盖了真实的不兼容;两者的受众、节奏、升级通道都不同。
    - 经 Claude Code 插件市场分发——只对 Claude Code 生效,Codex 评审看不到,也
      不随仓库锁版本。
    - 继续放 `.claude/skills/`——会被默认加载,并随模板分发给每个下游。
    - 由 review.sh 把关注点文件的内容拼进评审指令——更确定,但要改指令组装、受
      指令长度上限约束、还要配夹具测试。评审者本来就被要求先读 review-standards.md,
      新的读取要求与之同一信任级别;出现"没读"的实例再升级。
    - 本次顺带写 Worker 的 RPC / API 新规范——那是内容取舍,和结构搬迁分开做。
- 影响:
  - 下游升级到 1.7.0 时,**先**把写在 review-standards.md「技术栈评审关注点」里的
    内容挪到 `docs/review-focus.md`,再整体替换 `.ai-workflow/`;不装栈规范 skill 的
    项目,通用条目也要一并挪过去(细节见 CHANGELOG 1.7.0 升级指引)。
  - 从模板新建的项目多一步:删除随模板带来的顶层 `skills/`,用到的栈再安装。
  - `npx skills add` 不带 `--skill` 时会把本仓的 `rawf-*` 流程 skill 一并列出,安装
    命令务必带 `--skill`。
  - skills CLI 是第三方工具(实测版本 1.9.1)。下游入库的是规范文件本身,运行时不
    依赖 CLI;CLI 不可用时可手工拷目录并建链接。
  - 关注点的读取依赖评审者遵循指令,没有机器强制。
