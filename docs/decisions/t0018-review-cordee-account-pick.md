# t0018:评审账号由主会话按 cordee-codex skill 选,经 CODEX_HOME 传给评审脚本

- 日期:2026-12-05
- 背景:两个评审脚本一律用调用方环境里的默认 Codex 登录(`~/.codex`),这个账号额度
  用尽时评审以"codex exec 执行失败"结束。cordee 是管理本机多个 Codex 账号的命令行
  工具:每个账号一个独立的 CODEX_HOME,被问"现在该用哪个"时按额度给出一个 CODEX_HOME
  路径,以 `CODEX_HOME=<路径>` 运行官方 codex 即使用该账号。它随包分发一份 Agent
  Skills 格式的说明 `cordee-codex`(apt 安装后在
  `/usr/share/cordee/skills/cordee-codex/SKILL.md`),教 AI 工具在调用 codex 之前怎样
  选号、失败怎样回退、被限流后怎样重选。用户要求:评审时本机有 cordee 就用它选额度
  充沛的账号,没有就直接调用 codex。cordee 当时是 0.1.0,接口还会变。
- 决定:
  1. **选号在主会话,不在脚本。** 发起评审的 AI 在每次启动评审脚本之前按
     `cordee-codex` skill 选号;两个评审脚本不含任何 cordee 逻辑。
  2. **传的是账号目录,用 codex 原生的 `CODEX_HOME`。** 选出的环境
     (`env … CODEX_HOME=<路径>`)加在启动评审脚本的那一条命令上。脚本启动 codex 时
     原样继承自己的环境,不设置、不清除、不校验任何登录相关的变量;没有传就是默认
     登录。这是既有行为,本决定只是把它定为约定。
  3. **脚本只加一行回显**:环境里 `CODEX_HOME` 非空时,启动 codex 前向 stderr 写出
     本轮使用的账号目录。它说明用了哪个目录,不说明选号有没有执行过。
  4. **cordee 的知识只放在它自己的 skill 里。** `rawf-review` 与 `rawf-plan` 只写
     何时选号、环境加在哪条命令上、失败后何时重选,不重复 skill 里的命令与退出码。
     评审以"codex exec 执行失败"结束时,只有本轮经 cordee 选了号、且事件流文件里的
     报错是额度用尽或限流,才按 skill 重选后再跑一次;其它情况照旧报用户后停下。
  5. **skill 副本入库**:`.claude/skills/cordee-codex/SKILL.md` 是 cordee 随包分发的
     那份文件的逐字节副本,不改写,随模板分发给下游(归"可整体替换")。副本对应的
     cordee 版本记在模板 CHANGELOG 的条目里;cordee 发新版后由模板维护者手动替换,
     替换时核对两个 rawf skill 里对它的引用(小节名、"被限流后")是否仍然对得上。
  - 被否:
    - 选号写进两个脚本(脚本检测 cordee、调用 `pick`、限时、校验输出、回退)——本
      任务先按这一版实现并用桩测通,随后放弃。它把一个早期工具的命令行接口钉进了
      `.ai-workflow/`:cordee 每改一次接口,模板就要发版、下游就要整体替换;脚本也
      分不清 codex 失败是不是限流,只能"任何失败都重跑一次"。
    - 给脚本传一整条 codex 命令——脚本若执行调用方给的任意命令,"评审一定是真实
      codex 加固定的只读沙箱与 schema 参数"这道保证就弱了。
    - 脚本专用的账号变量(如 `RAWF_CODEX_HOME`),由脚本校验目录并清除
      `CODEX_API_KEY` / `CODEX_ACCESS_TOKEN`——多一个接口;清除那两个变量是 cordee 的
      规则,写进脚本又成了耦合。
    - skill 不入库,各机把安装目录软链到 `~/.claude/skills/`——随 cordee 升级自动
      跟版本,但下游项目拿不到,且两个 rawf skill 点名的 skill 可能不存在。
- 影响:
  - 没装 cordee 的机器行为不变;脚本只多一行有条件的输出。
  - 选号靠 AI 按 skill 执行,漏了不会报错,只是静默用默认登录;脚本没有回显即说明
    用的是默认目录。人手动运行脚本不会自动选号,要自己在命令前加
    `CODEX_HOME=<目录>`。
  - 模板与 cordee 之间的耦合只剩入库的副本。副本过时时,主会话按旧说明选号,失败
    则回到默认登录。
  - 没装 cordee 的下游也带着这份 skill;skill 的第一条规则就是"没有 cordee 照常运行
    codex",不产生行为。
  - 评审文件不记录所用账号,追溯靠发起命令与脚本回显的输出。
  - 涉及面:review.sh、plan-review.sh(各一行回显)、rawf-plan 与 rawf-review 两个
    skill、`.claude/skills/cordee-codex/`、README「依赖」「机制速览」与升级 diff
    命令、CHANGELOG 头部的受管路径归类。
