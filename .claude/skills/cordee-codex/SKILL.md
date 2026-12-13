---
name: cordee-codex
description: 以非交互方式调用 OpenAI Codex CLI(评审、`codex exec`、脚本里的 codex)之前使用:本机装有 cordee 时,先用 `cordee codex pick --path` 选出一个 Codex 账号的 CODEX_HOME,只用于那一次 codex 调用;没有 cordee 就照常运行 codex。用户提到多个 Codex 账号、额度或限流时也适用。
---

# cordee-codex:调用 codex 之前先让 cordee 选号

cordee 管理本机的多个 Codex 账号(每个账号一个独立的 CODEX_HOME),被问"现在该用哪个"时给出一个 CODEX_HOME 路径;
请求仍由官方 codex 自己发出。本文件随 cordee 安装在 `/usr/share/cordee/skills/cordee-codex/SKILL.md`,与同一版本的
命令行接口一致。

## 何时用

- 要以非交互方式运行 codex:代码评审、`codex exec`、脚本里的 codex 调用。
- 用户提到多个 Codex 账号、额度、限流,或问该用哪个账号。

用户自己在终端里交互使用的 `codex` 不在此列。

## 规则

1. **先检查**:`command -v cordee`。没有 cordee → 照常运行 codex,不安装、不提示。
2. **每次调用 codex 之前选号**:`cordee codex pick --path`。
   - 退出码 0:stdout 是一个 CODEX_HOME 路径。以 `CODEX_HOME=<路径>` 运行 codex,同时清除 `CODEX_API_KEY` 与
     `CODEX_ACCESS_TOKEN`(否则 codex 会改用 API key 身份,还可能让该 home 登出)。
   - 退出码 4(没有可用账号)或其它失败 → 用调用方原有的环境运行 codex(即默认登录),并在 stderr 说明一句。
3. **选出的环境只作用于这一次 codex 子进程**:写成 `env -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN CODEX_HOME=<路径> codex …`,
   不 `export`、不改动调用方 shell 的环境。因此同一个 shell 里先选号成功、后选号失败时,后一次用的是调用方最初的
   环境,而不是上一次选出的账号。环境也可以加在一条会启动 codex 的脚本命令上,由脚本启动的 codex 继承(见「脚本
   写法」③)。
4. **被限流后**:codex 报告额度用尽时,再调用一次,这一次选号带 `--max-age 0`(每个候选先重读额度,已耗尽的被排除,
   刚被选过的那个在 60 秒冷却里排到后面)。这一次选号失败同样回到调用方原有的环境。
5. **查询**:要知道有哪些账号、各自额度如何,用 `cordee codex list --json`(只读本地记录,不联网),输出
   `{"schema_version": 1, "accounts": [账号对象, ...]}`;账号对象的 `home` 就是该账号的 CODEX_HOME,要用指定的账号
   时直接取它。`pick --json` 的账号对象与之相同。
6. **所有账号都已耗尽时**:选号以退出码 4 失败、原因为 `all_exhausted`(`pick --json` 输出的 `error.details.reason`;
   文本形式的提示说所有候选账号的额度都已耗尽)时,可以运行 `cordee codex reset list --json` 查看哪些账号有重置卡
   (`accounts[].reset_credits.available`),并告诉用户可以自己运行 `cordee codex reset use <名称>` 用掉一张。

`pick` 的其它退出码:5(数据库由更新版本的 cordee 写过)、7(PATH 中没有 codex)等,一律按"其它失败"处理。

## 禁止

- 不读取、不复制、不显示任何 `auth.json`。
- 不替用户执行 `cordee codex add`、`login`、`remove`:登录要用户在浏览器里完成,删除不可恢复。
- 不替用户执行 `cordee codex reset use`:使用重置卡不可撤销,用不用、何时用由用户决定。
- 不把账号标识(用户 ID、workspace ID、邮箱)写进输出;账号以用户起的名称指代。

## 脚本写法

### ① 函数 `cordee_codex`

放进 bash 脚本后按 codex 的用法调用,如 `cordee_codex exec "…"`;返回 codex 的退出码。选号的附加参数取自
`CORDEE_PICK_FLAGS`(缺省为空),被限流后的那一次写成 `CORDEE_PICK_FLAGS='--max-age 0' cordee_codex exec "…"`。

```bash
# cordee_codex [codex 的参数...]:有 cordee 就先选号,选出的 CODEX_HOME 只用于这一次 codex;返回 codex 的退出码
cordee_codex() {
  local home code
  if ! command -v cordee >/dev/null 2>&1; then
    codex "$@"
    return
  fi
  # CORDEE_PICK_FLAGS 按空白拆成多个参数(如 --max-age 0);选号不读 stdin,stdin 留给 codex
  # shellcheck disable=SC2086
  if home=$(cordee codex pick --path ${CORDEE_PICK_FLAGS:-} </dev/null); then
    env -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN CODEX_HOME="$home" codex "$@"
  else
    code=$?
    if [ "$code" -eq 4 ]; then
      echo "cordee: no usable Codex account, running codex with the caller's environment" >&2
    else
      echo "cordee: pick failed (exit code $code), running codex with the caller's environment" >&2
    fi
    codex "$@"
  fi
}
```

### ② 不用函数:codex 前面还有 `setsid`、`timeout` 这类启动器时

启动器要直接启动 codex(或经 `env` 换成 codex,进程号不变),包不进函数。先选号,再把原来的一行拆成两支:

```bash
# 原来:setsid codex exec "${args[@]}" </dev/null >"$out" &
cordee_home=
if command -v cordee >/dev/null 2>&1; then
  cordee_home=$(cordee codex pick --path </dev/null) ||
    { echo "cordee: pick failed (exit code $?), running codex with the caller's environment" >&2; cordee_home=; }
fi
if [ -n "$cordee_home" ]; then
  setsid env -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN CODEX_HOME="$cordee_home" codex exec "${args[@]}" </dev/null >"$out" &
else
  setsid codex exec "${args[@]}" </dev/null >"$out" &
fi
codex_pid=$!
```

没有 cordee 时不提示;选号失败(含退出码 4)时在 stderr 说明一句,用调用方原有的环境运行 codex。选出的路径只放在不导出
的变量 `cordee_home` 里,环境只加在那一次 codex 上。AI 工具自己执行命令时也用这种形式(每条命令一个新 shell,同样不
`export`):

```bash
cordee_home=
if command -v cordee >/dev/null 2>&1; then
  cordee_home=$(cordee codex pick --path </dev/null) ||
    { echo "cordee: pick failed (exit code $?), running codex with the caller's environment" >&2; cordee_home=; }
fi
if [ -n "$cordee_home" ]; then
  env -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN CODEX_HOME="$cordee_home" codex exec "…"
else
  codex exec "…"
fi
```

### ③ 包装脚本:要运行的脚本自己会启动 codex,且不应为 cordee 改动

例如一个内部运行 `codex exec` 的评审脚本。选号步骤与 ② 相同,环境加在运行脚本的那条命令上,脚本启动的 codex 继承它;
脚本本身不含 cordee 逻辑:

```bash
# 原来:bash "$script"(脚本里自己运行 codex)
cordee_home=
if command -v cordee >/dev/null 2>&1; then
  cordee_home=$(cordee codex pick --path </dev/null) ||
    { echo "cordee: pick failed (exit code $?), running the script with the caller's environment" >&2; cordee_home=; }
fi
if [ -n "$cordee_home" ]; then
  env -u CODEX_API_KEY -u CODEX_ACCESS_TOKEN CODEX_HOME="$cordee_home" bash "$script"
else
  bash "$script"
fi
```

前提是脚本自己不改写 `CODEX_HOME`、不设置 `CODEX_API_KEY` 与 `CODEX_ACCESS_TOKEN`。没有 cordee 时不提示;选号失败
(含退出码 4)时在 stderr 说明一句,用调用方原有的环境运行脚本。脚本只报告 codex 失败,"被限流后"(规则 4)由调用方
根据脚本的输出与退出码判断:判断出是额度用尽时,以 `cordee codex pick --path --max-age 0` 重新选号,再运行一次脚本。
