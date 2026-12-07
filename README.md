# cross-model-view

Claude Code 的一个 mod：在聊天旁边开一个 **异构委派** 面板，实时显示本会话里每次委派给另一家模型（Codex、agy 等）的运行过程（它说的话、跑的命令、命令输出）和最终答复。新的运行开始时面板自动弹出，也可以用 `/cross-model-view` 打开。

## 数据来源

面板自己不调任何一家的命令行，只读委派脚本（skill `cross-model` 的一部分，Windows 是 `cross-model-run.ps1`，macOS 是 `cross-model-run.zsh`）为每次运行写在运行目录下的三个文件。运行目录在 Windows 上是 `%TEMP%\cross-model-runs\<运行 id>\`，在 macOS 上是 `$TMPDIR/cross-model-runs/<运行 id>/`，面板按会话报的平台找：

| 文件 | 内容 |
| --- | --- |
| `meta.json` | 运行的参数与状态（`via` 是哪一家、模型、强度、沙箱、工作目录、开始时间、会话 id、是否结束） |
| `steps.log` | 过程，边跑边追加：`<via>: ` 是它说的话，续行缩进同样的宽度；`  $ ` 是命令和结果状态；`  \| ` 是该命令输出的前 20 行 |
| `out.md` | 最终答复（`meta.json` 的 `out` 字段记着实际位置） |

命令的结果状态写在行尾的方括号里，各家用同一套词：`succeeded in <耗时>`、`exited <退出码> in <耗时>`、`failed`、`no result`。

只显示 `meta.json` 里 `session` 等于当前会话 `CLAUDE_CODE_SESSION_ID` 的运行。改这三个文件的格式时，两个平台的脚本、每家的 `vendors/<名字>/adapter.ps1` 与 `adapter.zsh`（过程行由它们写）和 `hooks/register.tsx` 要一起改。

## 安装

在终端会话的提示符下输入，然后回答 `y` 添加市场，再选安装范围：

```
/plugin install cross-model-view --marketplace songwait/cross-model-view
```

从命令行：

```powershell
claude plugin install cross-model-view --marketplace songwait/cross-model-view
```

桌面版里 `/plugin` 不可用：点提示框旁的 +，选 Plugins，Add marketplace 填 `songwait/cross-model-view`，再 Add plugin。

## 本地开发

把仓库放在 `~/.claude/mods/cross-model-view`，上一级 `~/.claude/mods/` 作为本地市场 `local-mods`，它的 `.claude-plugin/marketplace.json` 里条目写 `"source": "./cross-model-view"`：

```powershell
claude plugin marketplace add $env:USERPROFILE\.claude\mods
claude plugin install cross-model-view@local-mods
```

市场条目用的是相对路径，所以引擎直接读这个目录：改完文件后在会话里 `/reload-plugins`（或重开会话）即可，不用重装。

改动之后校验并跑测试。`claude` 不在 PATH 上时，用当前会话进程的可执行文件：

```powershell
$claude = (Get-Process -Id $env:CLAUDE_PID).Path
& $claude plugin validate $env:USERPROFILE\.claude\mods\cross-model-view
& $claude plugin test     $env:USERPROFILE\.claude\mods\cross-model-view
```

测试在 `hooks/register.test.tsx`，覆盖终端、桌面、VS Code、移动端四种界面。
