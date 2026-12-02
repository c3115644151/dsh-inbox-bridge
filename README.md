# GitHub inbox

[![CI](https://github.com/c3115644151/dsh-inbox-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/c3115644151/dsh-inbox-bridge/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-inbox-bridge?logo=npm&label=npm)](https://www.npmjs.com/package/dsh-inbox-bridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Market index](https://img.shields.io/badge/%E6%8F%92%E4%BB%B6%E5%B8%82%E5%9C%BA-index.json-2f6feb.svg)](https://c3115644151.github.io/dsh-inbox-bridge/index.json)

[English](README.en.md) | 中文

`dsh-inbox-bridge` 是一个 DSH 插件，给每个会话配一个自己的 GitHub 通知器：它盯着**你这个会话在 GitHub 上的动作有没有得到回应**——自己开的 PR 挂了 CI、收到了评审意见，指派的 issue 有了动静，评论里有人 @ 你——把结果汇成一条消息送到该会话面前。会话空闲又遇到要紧的事，它还能主动开一轮，让 agent 自己去修、去审、去接。

它不管「GitHub 账号上有什么消息」，只管「我这个 agent 做的事有没有回音」。所以它和账号解耦：同一个账号下的多个会话各自收各自的事。

<p align="center">
  <img src="https://c3115644151.github.io/dsh-inbox-bridge/assets/panel.png" width="300" alt="面板：待处理的事实、提醒方式与节奏、接管的仓库">
</p>

## 为什么需要它

使用 agent 编写代码时，仓库中的工作并不随对话推进。一次 CI 运行耗时数分钟至数十分钟，期间 agent 已转向其他改动，失败发生时它无从得知；评审意见到达、issue 被接手，同样无人处理。等到事后查阅，往往已错过应当处理的时间。

本插件的意图是让 agent 自行承担这件事：每轮取一次数，把「你所做的事现在需要你」的事实带入上下文。开发与仓库维护因此不再互相打断，agent 以维护者的方式维持仓库状态，而不依赖使用者回看。

这也是它只读的原因：它负责让 agent 知道该做什么；执行的是 agent 自己那一轮，而非在后台代替使用者修改仓库。

## 它做什么

- **按身份判断相关性。** 用 `gh` 的登录身份（或配置的 App 身份）查询，只保留作者、评审人、指派对象或提及对象为本账号的事实；他人 PR 的失败、无关仓库的变动不进入队列。这些事实还只在**本机可响应的仓库**排队：没有会话在该仓库工作、也没有会话接管时，搜索命中只记账、不入队，轮询会说明忽略的数量。
- **我维护的仓库中产生的事项同样属于我。** 仓库对本账号为 owner 或 admin 时，他人开进的 PR 与 issue 属于维护者应当看到的事项，不必等待指派或提及。非本人维护的仓库不计入：那里的 PR 与本账号无关。
- **本人事项，随处可达。** 除当前仓库外，插件搜索整个账号可读的范围：在别的仓库开的 PR、被指派的 issue、被 @ 的评论，其回音均送达正在工作的会话。key 附带状态摘要（开启/合并/关闭与评论数），因此「有人回复」会再次通知；首次轮询只记录基线，不回溯历年已关闭的 PR。
- **接管仓库后，方承担整仓事务。** 打开工作区的第一个会话自动接管该仓库；接管之后，仓库级事实（默认分支 CI、安全告警）才归该会话。接管可手动添加或释放，一个仓库允许有多个接管者。
- **两级归属。** 仓库级事实只投给接管者；条目级事实（某个 PR、某个 issue）投给在该仓库工作的会话。两类同时命中时，同一条事实只通知一个会话。
- **轮询跟随回合。** 会话开始时一次、进行中每 1 分钟一次、结束时一次，空闲会话不发请求；启用 `delivery: wakeup` 后，空闲期间亦按同一间隔读取。
- **安全与合并状态同样纳入。** 开启的 Dependabot 告警、code scanning 告警，以及本人 PR 与基分支的冲突或落后，按 CI 失败同等对待。
- **定时工作流单独计。** `schedule` 触发的失败标明为定时任务，不与「最后一次推送失败」合并；本人 PR 收到评审意见时将意见本身报出，推送新提交后自行收口。
- **读过的通知线程标记为已读。** 固定行为，无开关：轮询时以同一次 `gh` 调用把已读线程标记为已读，避免重复提示。没有浏览器窗口，也不需要登录；只处理该实例接管的仓库。**此功能需要 `gh` 令牌具备 `notifications` 权限**（`gh auth refresh -h github.com -s notifications`，`doctor` 会报告是否已具备）。面板第一屏对应行提供「一键补」：Host 启动设备码流程并在面板显示验证码；面板因焦点转移关闭后重新打开，同一验证码仍可读取，重复点击不会启动第二个流程。
- **送达上下文，仅在必要时开一轮。** 默认仅在同一回合的后续步骤中被读到（`inject` 不唤醒驱动器，也不打断工具循环），因此持续工作的会话同样可以收到；启用 `delivery: wakeup` 后，仅在角色命中 `wakeOn`、会话空闲满 15 分钟、每会话连续不超过 3 次、每小时不超过 2 次时主动开启一轮，其余情况在该回合的下一个注入点交付。送达后标记为 `delivered`，未处理者 6 小时后重新提醒一次。
- **处理方式由会话决定。** 「处理方式」分为两档：直接处理（默认，收到即动手）与先确认（先完成当前工作，再汇总汇报，等待使用者反馈）。该设置不改变送达，也不决定是否开启新一轮。

## 你会看到什么

出现在回合开头，一行一条，只有事实本身：

> 【告知】 2 条 · 后台派发，不是用户提问
> - [请你评审] example-org/example-repo#23 fix: retry on flaky upload https://github.com/…
> - [CI 失败] example-org/example-repo chore: release 2.3.1 https://github.com/…

方括号里是它要你做的那件事，后面依次是仓库与编号、标题、链接。可能出现的还有 `CI 恢复`、`定时任务失败`、`指派给你的 issue`、`有人 @ 你`、`你的 PR 有新评审`、`你的 PR 有冲突`、`依赖告警`、`代码告警`。

**通知里不写插件自己的事**：不报读取用的身份，不报轮询节奏与唤醒规则，也不塞收口命令——那些属于配置和文档，写进上下文只是占地方。需要看队列或手动收口时：`inbox-bridge.mjs list` / `ack --done -- <key>`。

## 它怎么运作

<p align="center">
  <img src="docs/assets/architecture.png" width="640" alt="会话、插件、采集器与 GitHub 之间的流向">
</p>

三个边界：**GitHub 只读**（按身份查，不改动）；**插件只负责知道与何时开口**；**动手发生在会话的那一轮里**。轮询跟着回合走，事件按仓库级/条目级分给会话，只有该负责的那个会被叫起来。交互版见 [architecture.html](docs/assets/architecture.html)。

## 界面

输入框下方的状态行里有一个胶囊：有未处理事件时，图标右上角出现一个蓝点，旁边是数量。鼠标悬停展开面板：

- 事件列表：角色、仓库、标题（可点开）、时间。
- 身份、上次轮询时间。
- 两组开关：提醒方式（仅注入 / 主动唤醒；选中「主动唤醒」后按钮右侧出现 `⌄`，点它展开「节奏」两行）、处理方式（直接处理 / 先确认——每个会话自己选），外加接管的仓库清单（粘贴仓库链接或写 `owner/name` 接管；`×` 释放）。

每个按钮的悬停提示写明了它的作用。改动立即生效，记录在状态根的 `inbox-bridge/prefs.json`，不修改 DSH 的插件配置；重置后回到配置里的值。面板按会话取数：切换会话显示该会话接管了什么、会收到什么。

## 安装

需要 DSH，以及一个已在本机登录的 `gh`（`gh auth status` 可验证）。支持 Windows、macOS 与 Linux。

**从插件市场**（DSH 内置「插件 → 发现」）：添加索引源，地址填

```text
https://c3115644151.github.io/dsh-inbox-bridge/index.json
```

列表里会出现 GitHub inbox，安装后即可用。

**从源码：**

```powershell
git clone https://github.com/c3115644151/dsh-inbox-bridge
dsh plugin add ./dsh-inbox-bridge
```

**从 npm**（profile 里能跑 pnpm 即可）：

```powershell
dsh plugin add dsh-inbox-bridge
```

三条路装的是同一个包，版本见 [npm](https://www.npmjs.com/package/dsh-inbox-bridge)。

安装后在插件配置里指定工作目录 `cwd`。仓库名与身份都从该目录的 `git remote` 与 `gh` 读取，不需要另外填写。

想确认它到底能看见什么：`node scripts/inbox-bridge.mjs doctor` 逐项检查身份、仓库可读性、上次轮询与队列；某件事没到眼前，用 `node scripts/inbox-bridge.mjs explain <key>` 看它卡在哪一步。

## 配置

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `cwd` | DSH 进程工作目录 | 状态文件位置；推断仓库的起点 |
| `repo` / `repos` | `[]` | 实例级接管：无论哪个会话都盯这些 `owner/name`。平时不用写——会话接管会自动并进来 |
| `delivery` | `quiet` | `quiet` 只入队；`wakeup` 可在会话空闲时主动开启一轮 |
| `wakeOn` | 空 | `wakeup` 下允许唤醒的角色白名单；为空则永不唤醒 |
| `clear` | `repo` | 把读过的通知标为已读：`repo` / `all` / `off`。只清自己读过的，不动别人的 |

完整配置、命令行与状态文件见 [配置与命令](docs/configuration.md)。

## 边界

- **只读。** 不合并、不评论、不修改仓库。
- **默认不主动开启对话。** 只有显式设置 `delivery: wakeup` 且命中 `wakeOn`、会话足够空闲、两个预算都还有余额时才会；任何一道门不过，就退回「照常交给它、只是不替它开轮」。
- **一件事实只叫一个会话。** 它不仲裁并发行动：同一个 PR 不会同时唤醒两个会话，但已经动手的两个 agent 之间它管不了。
- **不用浏览器，也不用登录。** 清掉读过的线程靠 `PATCH /notifications/threads/<id>`，和读收件箱同一条 `gh` 调用；令牌要有 `notifications` 权限，`inbox-bridge doctor` 会直说有没有。GitHub 网页上的「Done」没有公开接口，所以插件不追求那个状态：对它来说，已读和 Done 是一回事——两者都不再出现在未读流里。
- **只碰自己接管的仓库。** 只清它按接管范围读到的那些线程，不动你账号上别处的账。
- **状态在本机，而且不放在你的项目里。** 存在插件自己的状态根（`$DSH_HOME/inbox-bridge`，可用 `INBOX_STATE_ROOT` 改），不跨机器同步；项目目录只读、被同步或被别的账号占着都不影响它。

## 更多

- 归属规则、轮询时机、状态机与已知限制：[工作原理](docs/how-it-works.md)
- 全部配置项、命令行、身份与角色：[配置与命令](docs/configuration.md)
- 版本变更：[CHANGELOG.md](CHANGELOG.md)
- 后续计划：[ROADMAP.md](ROADMAP.md)
- 参与开发：[CONTRIBUTING.md](CONTRIBUTING.md)