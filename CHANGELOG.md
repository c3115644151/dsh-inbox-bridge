## 未发布（等确认后定版本号）

- **PR 的回音发给推送的那个会话，不再一律发给接管仓库的会话。** 症状（用户报告）：一个会话接管仓库、另一个会话在同一台机器上没接管它、往它推分支并开 PR，CI 结果却回到接管者；接管者给自己仓库开的 PR，结果又回到它自己，两边都不是动手的那一方。根因：本机所有会话共用一个 GitHub 身份，事件作者字段对每个会话都一样；而 CI 与 `recovered` 一律按仓库级处理，只发给接管者，PR 的 `headRefName` 虽已抓取却不参与归属。改动：CI 与恢复类事件带上 `branch` 与 `ledger`（`isLedgerBranch`：空分支或 `main` 为仓库自身的账，其余为某个分支的活），非 ledger 的降为条目级；条目级事实带分支时，归属先筛「同一仓库里、检出这个分支」的会话（`branchOf` → `git rev-parse --abbrev-ref HEAD`，与仓库名同一缓存窗口），筛不到才退回「在这个仓库里干活的会话」。证据：`npm run verify` **179 通过** + `docs:check` + `verify:install`；新增「a pull request's branch is that author's work; the default branch is the ledger」「two sessions in one repository are told apart by the branch they are on」「the session's branch comes from its own checkout…」与抓取侧「a run names its branch…」；**反向验证**——把 `eventTier` 改回「CI 一律仓库级」、以及去掉 `audienceFor` 的分支筛选，对应测试各自立刻变红（`.work/reverse-check-routing.mjs` 两次都「拦住」）。决策见 `docs/decisions.md` D-025。
- 口径同轮更新：`docs/how-it-works.md` 的两级归属表把「默认分支 CI / PR 分支上的 CI」分开写，并说明「同一台机器只有一个身份，能区分的是分支」。

## 3.6.0

- **更新提示变成可点的动作。** 症状（用户报告）：面板只写「有新版本 x.y.z」，没有任何入口，用户必须自己判断该在哪个目录、用哪个包管理器、带什么参数；而 DSH 托管 profile 后这些都不在文档能覆盖的范围内。改动：`status.json` 新增 `updateJob`；页面新增 `UpdateRow`（四态：可更新 / 安装中 / 已安装 / 失败），按钮触发 `set=update`；Host 的 `startUpdate` 扫描 `~/.dsh/profiles/*/package.json` 找出加载本插件的 profile（有 `node_modules/dsh-inbox-bridge` 实体路径与当前代码一致者优先），用**客户端自带**的 node + pnpm 执行 `pnpm add dsh-inbox-bridge@<版本> --config.minimum-release-age=0`，客户端无 pnpm 时退回 `npm install`；**不重启**，文案与日志都写「重启 DSH 后生效」。证据：`npm run verify` **175 通过** + `docs:check` + `verify:install`；新增 `client.test.mjs` 三态断言与宿主侧 `the update runs through the client's own pnpm…`、`the profile that loads this checkout is the one an update may touch`；反向验证——把 `h(UpdateRow, …)` 换成 `null`，前者立刻红（`the update button was not rendered`）；令 `runtimeBinaries` 永不发现 pnpm，后者立刻红。过程中 `UpdateRow` 一开始写在缺少 `busy` 的作用域（与 3.3.2 同因），由客户端测试先拦下，未进入发布。
- **发布节奏成为可执行的闸门。** 症状（用户报告）：版本号增长过快，同一件事的多轮小修各发一版，等于让用户当回归测试。改动：`scripts/release.mjs` 在非 `feat` 版本且距上一次 release 提交不足 3 小时时停下，要求 `--allow-early "<为什么不能等>"`，理由打印在日志里；窗口由 `INBOX_RELEASE_MIN_GAP_MINUTES` 调整。口径同步写进 `AGENTS.md`：「版本号是批次的承诺，不是编辑的收据」。证据：用真实历史核对判据——上次发布提交 `2026-12-02T23:42:34+08:00`，间隔 94 分钟，此时 patch 发布会先停。
- 口径同轮更新：`docs/configuration.md` 新增「页面上的『更新』按钮」（执行的命令、选目录与选包管理器的规则、不重启、已知失败情形），`docs/how-it-works.md` 的承诺表改为「点按钮即安装；重启归用户」。

## 3.5.1

- **修复 3.5.0 引入的一条 CI 红灯：新增断言只认中文文案。** 症状：3.5.0 的 `test (ubuntu-latest)` 与 `test (windows-latest)` 在 `the takeover row offers detection, and every label it draws is a real string` 上失败，报 `the detect button was not rendered`；本地（zh）通过，CI（en-US）失败。根因：断言写死了「检测本地仓库」，而按钮文案随宿主语言切换。改动：断言同时接受 `检测本地仓库` 与 `detect`，与 PR #13 恢复 pending 标签时的跨 locale 写法一致。证据：本地 `node --test client.test.mjs` 3 条通过；反向验证——把两种语言的 `detect` 文案都改成占位串，该断言立刻失败（`the detect button was not rendered`），还原后通过。

## 3.5.0

- **接管仓库在重启后不再被清空。** 症状（用户报告）：B 机上接管过的仓库每次重启 DSH 后清空，最初那条删除后再也回不来，于是没有会话维护任何仓库。根因：宿主关闭时逐条销毁会话上下文，与「用户关闭该会话」走同一条析构路径，而析构函数把该会话的订阅从覆盖层删掉——每次重启等于删一遍清单；会话 id 又不适合当记账单位（关闭会话、重启宿主、同目录新开对话都会换 id）。改动：手动接管同时记在会话名下（`sessionRepos`）与工作区名下（`workspaceRepos[<cwd>]`）；会话注册时若无自己的清单则继承工作区记录；析构只释放会话独占的部分（`subscriptionAfterClose`）。自动接管保持会话级，不扩散到同目录的其他会话。证据：新增「a takeover made from the panel outlives the session that made it」等 4 条测试；反向验证——把「保留工作区记录」改回「一律删除」，该测试立刻红。决策见 `docs/decisions.md` D-024。
- **新增「检测本地仓库」。** 面板接管区旁边一个按钮，读取本机已打开工作区指向的仓库（`git remote get-url origin`），列出候选并标注是否已接管，由使用者逐条决定（`set=detect`，只读）。证据：`detectCandidates` 单测（真实临时 git 仓库）+ 客户端渲染断言（按钮存在、无 `undefined` 文案）。
- **送达但未处理的事实，在回合结束时再提一次。** 症状（用户报告）：仓库里别人的 PR 一天没送到；恢复归属后一分钟内送达，但当时会话正在长回合中，判据为 `no wakeup: not-idle`，消息只被注入，队列记为 `delivered`，没有任何行动。改动：会话转入空闲时，本次轮询带 `reRaise`（`INBOX_RE_RAISE`），`classify` 把「已送达、未处理、仅投递一次」的事实按到期处理，交由六道门决定是否真正开一轮；投递总数仍以两次为上限，之后按 6 小时窗口收口。证据：新增「the first delivery is due again when a turn ends without an ack」，覆盖未到期、重提、上限与 pending 不受影响四种情形。
- **CI 失败以作业为准，取消不算失败。** 症状：一条定时运行的 run 结论为 `failure`，但作业全部是 success 或 cancelled（GitHub 在某作业被取消时会把整条 run 标成失败），于是产生了误报。改动：`runVerdict(jobs)` 在 run 结论为 `failure` 时读取作业；没有任何 `failure`/`timed_out`/`startup_failure`/`action_required` 作业则不产生事件；作业列表读不到时保持原判据。证据：新增「a run whose jobs were all cancelled is not a failure」，同时覆盖真失败仍报、读取失败仍报两种边界。
- **文本口径改为书面语。** `README.md` / `README.en.md` 的引言与能力说明、`docs/how-it-works.md` 与 `docs/configuration.md` 的新增段落，统一为陈述式表述，不使用第二人称劝告与评价性修饰。
- 测试并入 PR #13 的跨 locale 断言（`test: restore the pending-label assertion`），`npm run verify` **172 通过** + `docs:check` + `verify:install` 全绿。

## 3.4.2

- **「一键补」的设备码不再随面板消失。** 症状（PR #12 报告，本机 3.3.x 起一直存在）：点了「一键补」，码出来了；人切去浏览器同意，面板因为失去焦点而卸载，`SetupList` 的 `fix` 是组件本地状态，随之消失；再点一次，Host 又起一个 `gh auth refresh`，给出的是**另一个码**，而第一个进程还在等——按钮停在「已发出…」，屏幕上没有可用的码。改了什么：设备流的所有权移到 Host（`createScopeFixer`：一个进程、一份最后答案、一个 `pending` 标志），通过 `status.json` 的 `setupFix` 下发给页面；页面只留「正在点」这个瞬时状态，码从 `setupFix` 读，所以重开面板会拿回同一个码，重复点会加入进行中的请求或复用还在运行的子进程。`gh` 始终不打印码时，子进程被杀掉、行上写出原因，而不是让按钮一直禁用。证据：`npm test` **165 全绿**；**反向验证**——新测试「a device code fetched by the Host is still on screen when the panel reopens」对 3.4.1 的 `client.js` 立刻红（重开的面板里没有那个码），把 `createScopeFixer` 的两条复用分支关掉，宿主侧「a second click reuses the device flow that is still waiting」「two clicks before the code arrive share one gh process」两条同时红；`docs:check` ok。
- 口径同轮更新：`README` ×2 写用户可见行为（码会回来、重复点不会另起流程），`docs/configuration.md` 写按钮，`docs/how-it-works.md` 写机制（Host 拥有设备流与最后答案）。

## 3.4.1

- **主动唤醒不再往正在干活的会话里塞排队轮次。** 症状（用户实测）：`delivery: wakeup` 下消息确实来了，但它**排队**而不是注入，要等 agent 干完当前回合才发出；期间越积越多，每一条都换来「再开一轮」。于是主动唤醒反而比被动（`quiet`）慢——后者一直能注入到进行中的回合。根因：送达修好之后，唤醒侧漏了同一条判据。`wakePlan` 的「空闲」读的是 `lastActive`（最后一次状态变化），一个已经跑了 30 分钟的会话这个时间戳早就超过 `wakeAfterIdleMs`，于是被判成「够安静」，接着 `followup()` 排队一条提示词并唤醒驱动器——每次轮询加一轮，当前回合结束前一个字也不说。改了什么：唤醒新增第六道门 `agent.status !== "running"`（`why: "running"`），正在跑的会话一律走 `inject`（在它的下一个步骤读到，不排新轮次）；已经在跑的会话本来就没有「开一轮」这回事，轮次已经开着。证据：新增测试「a session in the middle of a long turn is injected into, never queued as a new turn」——running + 老 `lastActive` 必须 `why: "running"` 且不唤醒，同一事实给 idle 会话仍会开一轮；**反向验证**：把守卫改成 `if (false && …)`，该测试立刻红（`a running session must not be woken`）。`npm run verify` 全绿。决策见 `docs/decisions.md` D-023 末段。

## 3.4.0

- **一直在工作的会话，终于收得到消息了。** 症状：本机会话积压 12 条（其中 11 条是它自己接管仓库的 CI 恢复通知，等了 25 分钟到 8 小时），日志每分钟写一遍 `held 11 event(s): 1 agent(s) running`，一条也没送到 agent。根因不是队列坏了，是判据错了：投递层把「agent 正在跑一个回合」当成不能送，于是 `batches` 为空、整批 held；而几乎不空闲的会话在每次轮询时都「正在跑」——越勤快越收不到东西。宿主文档 `@deepseek-ai/dsh-agent/README.zh.md` 写明 `inject()` 是「添加面向模型的上下文但**不唤醒驱动器**」，内容在**后续步骤**被读到：它本来就不打断、不开轮次。改了什么：候选集合改成整份名册，`running` 只挡唤醒（`wakePlan` 的 `not-idle` 本来就挡着），不挡送达；`held` 只剩「没有归属」一种含义；`injectWhileRunning` 配置键删除（它承诺的「打断」并不存在）。证据：新增测试「a session that is always mid-turn still gets its facts」（running 的会话 + 一条被它 claim 的条目事实 → 必须 `inject` 到）；**反向验证**：把 `if (agent.status === "running") continue;` 加回批处理循环，该测试立刻红（`a running session was never handed its fact`）。`npm run verify` **161 全绿** + docs:check + verify:install。决策见 `docs/decisions.md` D-023。
- **顺带删掉两条为误解服务的测试。** 「only idle agents take a notice now」与「the interrupt switch delivers to running agents too」断言的是错误判据本身；换成上面那条行为测试。

## 3.3.3

- **「一键补」遇到旧宿主时，说人话。** 症状：面板上点「一键补」，回来的是一句 `unknown setting: fixscope`。原因是这个插件的两半分次重载：页面那一半跟着文件走，宿主那一半只在应用重启时加载——于是新按钮会撞上还没见过它的旧宿主，而那句原文只是在报告「我不认识这个动作」。改了什么：页面把 `unknown setting` 翻成一句能照做的说明（重启 DSH 后按钮即可用，等不及就先跑命令），其余错误原样透传。证据：`client.test.mjs` 仍渲染 8 个组件无异常；`npm run verify` 连跑三次 **163 全绿**。
- **顺便修掉一条会假红的等待预算。** `wakeup reads while sessions are idle` 的等待从 8 秒放宽到 20 秒：它要等一个真实子进程起来，而这个文件现在与其他测试文件并行跑，负载下 8 秒不够。它主张的是「空闲时最终会去读」，从来不是「8 秒内读到」。
## 3.3.2

- **面板又能打开了：胶囊变大、点不开是同一个原因。** 症状：胶囊变大、点击没有任何反应。宿主日志里只有一行 `client: render failed: busy is not defined`——3.2.0 的清单块写在了 `InboxBar` 里，却用了住在 `Controls` 里的 `busy`/`fixing`/`fix`/`requestScope`，于是面板第一次渲染就抛错，`Guard` 把整块界面吞掉。改了什么：清单抽成独立组件 `SetupList`，自带 `busy`/`fix`/`error`——它是面板里唯一需要这些状态的部分，按钮就应该和它的状态住在一起。
- **发布前先看它能不能画出来。** `node --check` 看不见「名字不在作用域里」，这个包也没有构建步骤，所以这类错误唯一的证据是发布之后的宿主日志——连续两轮都是这样。新增 `client.test.mjs`：按宿主的方式加载包（`window.__ModuleLoader__.load`），替身 React，用一份「还有待办」的 status 渲染状态栏，**展开面板**，把每个函数组件调用一次，并断言 `InboxBar`、`SetupList`、`Controls` 真的被走到（「没抛异常」不足以说明面板画出来了）。反向验证：同一套装置对 3.3.1 发出的那份 `client.js` 立刻抛 `ReferenceError: busy is not defined`（行号正是发出去的那一行），对本提交则渲染 8 个组件、无异常。`npm run verify` 已包含它。证据：`npm run verify` **163 测试全绿** + `docs:check` + `verify:install`。
## 3.3.1

- **等设备码的那个等待不再可能挂住。** 症状：CI 上 `a device flow that never prints a code says so instead of hanging` 被判 `cancelledByParent`，原因写着 `Promise resolution is still pending but the event loop has already resolved`——等待用的定时器 `unref()` 过，宿主里如果刚好没有别的事，事件循环先退出，这个 Promise 就永远不 resolve，点按钮的人看到的是「已发出…」一直不结束。改了什么：定时器不再 `unref()`，`finish()` 在给出答案时 `clearTimeout`（顺带解决「答案早到、12 秒的定时器还留着」这个尾巴）。证据：`npm test` **167 全绿、cancelled 0**；另写了一个「空事件循环」脚本复现 CI 条件，修复前挂住、修复后输出 `{"ok":false,"reason":"gh did not print a one-time code"}`。
## 3.3.0

- **令牌权限那一行现在是个按钮，点一下就把码给你。** 症状：3.2.0 的清单只说「缺 notifications 权限，跑 `gh auth refresh -h github.com -s notifications`」——对一个不知道终端在哪的人，这条命令等于没有。改了什么：先确认这条命令**不需要终端**（实跑 `gh auth refresh --clipboard`：码直接打在 stderr 的 `! One-time code (94CD-B4B5) copied to clipboard` 上，进程随后等人同意）。于是 `startScopeFix()` 起这个进程、从输出里读设备码、把码和 `github.com/login/device` 交给面板；人在自己的浏览器里点一次同意，进程退出时 Host 立刻重探，那一行自己消失。面板上按「一键补」即可。证据：用**真实 gh** 跑通了同一条路径——`answer: {"ok":true,"code":"D665-54E1","url":"https://github.com/login/device","reason":null}`；新增 3 条测试（从 stderr 读码并大写、`gh` 不打印码时按超时给原因而不是挂住、spawn 抛错时原样报出）；另外补了「没探过就不下结论」：`setupChecklist({ probed: false })` 返回空清单，面板启动时先探一次（延迟 1.5 秒，不挡加载），因此**不会再出现「本机没有 gh」这种没看就说的断言**。`npm test` **167 全绿**。
- **为什么只有这一行有按钮。** 装 `gh` 是装软件、`gh auth login` 要选认证方式并贴一次密码——都不是「替人点一下」能完成的。所以那两行仍是命令与说明，只有设备码流程被做成按钮：它的全部交互就是「在浏览器里同意一次」。
## 3.2.0

- **装完第一屏是「还差几步」，不再是空事件列表。** 症状：一个从没听过这个插件的人装完、重载，看到的是一个安静的面板——没有事件，也没有一句「还缺什么」。他要撞上三道墙才会知道自己缺 `gh`、缺登录、缺接管，而撞墙时的提示分散在面板一行、日志一行和一个他不知道存在的 `doctor` 里。改了什么：新增 `probeSetup()`（问 `gh`：版本、登录名、令牌 scopes，三次短调用，每 10 分钟最多一次，**不在读状态的路径上**）、`setupChecklist()`（把事实排成 gh → 登录 → 令牌权限 → 接管仓库 → 状态根，每行带命令）与面板的清单块（只显示没做到的，做到就消失；文案在 `client.js` 分中英）。本机实跑：

  ```
  ok   gh          gh version 2.103.3 (2026-10-26)
  ok   login       c3115644151
  TODO scope       gist, project, read:org, repo, workflow -> gh auth refresh -h github.com -s notifications
  ok   repository  c3115644151/dsh-inbox-bridge
  ```

- 证据：新增 4 条测试（清单按顺序只报没做到的、无 `gh` 时不出现登录行、App 身份没有登录行、探针在 `gh` 缺席/未登录/正常三态下的返回值、scope 头的共享解析含 `read:org` 这种带冒号的 scope）；`npm test` **164 全绿**；`verify:install` 通过；`doctor` 仍报同一条 scope 警告（解析已换成共享实现）。

- 顺手把 `doctor` 里那份内联的 scope 头解析换成 `parseOauthScopes()`（住在 `scripts/github-inbox.mjs`）：同一个头两处解析会漂，然后页面和 doctor 各说一套。
## 3.1.2

- **第一次运行失败时，告诉人下一步做什么。** 症状：新装的机器上 `gh` 还没登录，插件每轮只念一句 `poll skipped: gh is not authenticated`——本机日志里实测连续三次都是这句——而会话里收到的是「暂时读不到 工作区（gh is not authenticated），先做手头的事」。装的人读不出「该去登录」这一步。改了什么：`formatOfflineNotice` 把认得的原因配上对应的一步——`gh is not authenticated` / `bad credentials` / `HTTP 401|403` → 「在终端跑一次 `gh auth login`，插件下一轮会自己恢复」；`no repository` → 「面板里粘贴一个仓库链接，或在 git 仓库的目录里开会话」。认不出的原因**不加建议**：一句错的下一步比没有更坏。证据：新增测试 `a first run without gh is told what to run, not just what failed` 覆盖三例（两个第一道墙 + 一个必须不带建议的未知原因）；`npm test` **160 全绿**。

## 3.1.1

- **令牌缺权限时，不再每分钟刷同一句 404。** 3.0.0 把「清掉读过的线程」交给 `PATCH /notifications/threads/<id>` 之后，新装用户会撞上一个默认值：`gh auth login` 给的 scopes 是 `gist, project, read:org, repo, workflow`——**没有 `notifications`**。于是每个线程每轮都回同一个 404，只写进日志；用户看到的是「GitHub 收件箱里的通知永远不消」，而插件看起来一切正常。改了什么：`markReadVerdict()` 把失败归成「因」而不是「条」，日志**每个原因只写一次**并附 `gh auth refresh -h github.com -s notifications`；轮询在拒绝后**停 30 分钟再试**（`MARK_READ_RECHECK_MS`），补上权限会自动恢复；面板加一行「读过的通知还留在 GitHub 收件箱里（令牌缺 notifications 权限）」，悬停给出同一条命令。证据：两条新测试（scope 404 → 一句话带命令、其它原因原样透传且不给 scope 提示、空失败不算 verdict）；157→**159 全绿**。

## 3.1.0

- **状态不再写进你的项目目录，装到哪台机器都能用。** 症状：另一台机器上安装正常、`gh` 登录正常、仓库权限正常，但点「接管仓库」直接报 `could not write C:\…\.work\inbox-bridge — EPERM: operation not permitted, mkdir`，什么设置都记不住。根因是状态一直写在 `<cwd>/.work` 下——把「插件能不能工作」绑在「用户项目目录能不能写」上，而那个目录常常不能：只读或同步中的项目、别的账号建的目录、被 Defender 受控文件夹访问盯上的桌面、目标已消失的 Junction。这类失败在插件内部无解，装的人只能去跑 `icacls`，还不一定有管理员。改了什么：新增 `scripts/state-root.mjs`，独占「状态放哪」这一个问题，顺序是 `INBOX_STATE_ROOT`（相对路径按 `cwd` 解析）→ `$DSH_HOME`（默认 `~/.dsh`）→ `<cwd>/.work`，**第一个真正能建、能写的胜出**（探针是建目录 + 写临时文件，不是查权限位）；选中的根通过 `INBOX_STATE_ROOT` 传给抓取器与 ack 子进程，`runtime.json` 记 `state.root`/`state.from`；一次都没写成时 `doctor` 的 `state` 项为 fail 并给原因，面板有一行「状态写不进去」。证据：`npm test` **157 全绿**（新增 `scripts/state-root.test.mjs` 5 条：显式根优先且按 cwd 解析、写不了就跳过而不是变成 EPERM、全都写不了时逐条报出、旧队列一次性复制而不覆盖、根目录随队列与抓取器目录一起就绪）；A 机实跑 `doctor`：`状态根 C:\Users\NUC\.dsh（来自 DSH_HOME）`，队列仍是 `done 176`——迁移把旧 `.work` 的队列与 16 个仓库的 baseline 复制过去了。
- **升级不会看起来「机器把队列忘了」。** 第一次用新根时，旧根的 `state.json`、`prefs.json`、`labels.json` 与 `github-inbox/state.json` 被复制过去；目标已有状态就不覆盖；日志不搬，因为日志记的是它自己那次运行。
- **`doctor` 多一项 `state`**：用哪个根、由谁决定、迁了几个文件；一个根都写不进去时直接 fail，并给出「设 `INBOX_STATE_ROOT` 或修那个路径」的下一步。
- **文档同轮改口径**：`docs/configuration.md` 的「状态放在哪」重写（含顺序、探针、迁移、文件清单），`cwd` 一行不再声称决定状态位置；`README.md`/`README.en.md` 的「状态在本机」改口；`docs/how-it-works.md` 的单机边界同步；`docs/decisions.md` 新增 D-022（含四条被否掉的替代方案）；`AGENTS.md` 仓库形状表加 `scripts/state-root.mjs`。

## 3.0.0

- **清掉读过的线程不再需要浏览器，也不用登录。** 症状：点「打开登录窗口」跳出来的是一个没有书签、没有已保存密码的陌生浏览器；混进来的那条报错是 `clear-inbox: the browser never opened http://127.0.0.1:9333`，只落在日志里；与此同时 GitHub 上的通知一直不消，面板那行提醒每轮重新投递一遍。根因是 2.x 把「清掉读过的」拆成两层：条目级标已读走 API，仓库级去点网页上的 Done——而 Done 是网页状态，不是 API 状态。改了什么：删掉 `scripts/clear-inbox.mjs`（584 行 CDP 客户端）、整套 sign-in（`openSignIn`/`checkSignIn`/`signInLaunch`/`spawnSignIn`）、`sweep` 与 `signInCooldownMs` 两个配置键、面板的登录行与八句提示、浏览器 profile 目录。清理由 `pollOnce` 里的 `markThreadsRead` 完成（`PATCH /notifications/threads/<id>`），和读收件箱同一条 `gh` 调用。证据：`npm test` 150 全绿（删掉 18 条浏览器相关、新增 2 条 doctor 检查）；全新 doctor 检查 `notifications` 在令牌缺权限时给出 `gh auth refresh -h github.com -s notifications`，测试两条（有权限 → ok、无权限 → warn + 命令），反向验证把 detail 去掉即红。
- **一项新前置条件：`gh` 令牌要带 `notifications` 权限。** 少这一项时 PATCH 回 404，正文写着 `This API operation needs the "notifications" scope`——读起来像插件坏了，所以 `doctor` 必须直说，`docs/configuration.md` 给出补法与「为什么 Done 不再追求」。加权限是叠加的（设备码流程，在用户自己的浏览器里完成），`repo` 等原有权限不受影响。
- **旧配置不再报错。** profile 里残留的 `sweep`、`signInCooldownMs`、`signIn` 三个键在 `mergeConfig` 里被丢弃而不是拒绝，旧的 `.work/browser-profile` 可以直接删。测试 `reading the inbox is on by default, and a dead sweep key is ignored` 坐实这一点。
- **文档同轮改口径**：`README.md`/`README.en.md`（顺手清理那条 + 边界两条）、`docs/how-it-works.md`（第 9 步改为 API 标已读并写清 Done 的取舍、面板段删掉登录说明、doctor 段）、`docs/configuration.md`（「清掉读过的线程要一项令牌权限」整节替换归档登录一节、配置表删两行）、`docs/decisions.md` 新增 D-021（含三条被否掉的替代方案：磨平窗口棱角、复制 cookie、接管运行中的浏览器）、市场详情页与首页同步。

## 2.26.0

- **别人开进我仓库的 PR / issue 会唤醒管理者了。** PR #11 在 2026-11-26 13:21Z 创建，抓取层 20 分钟后就生成了 `dsh-inbox-bridge#pr:11:incoming:awaiting-decision` 事件，却整整静音到用户手动来问——根因是 profile 的 `wakeOn` 里唯独没有 `incoming`，而唤醒的第一道门就是 `if (!wakeOn.includes(role)) continue`。incoming 是"主用机的仓库里来了新东西"，正是维护者最该看到的。profile 的 `wakeOn` 补上 `incoming`；新增测试 `a new PR or issue opened in my repository can wake its maintainer` 坐实机制，反向验证（拿掉 incoming → 唤醒落空）变红。
- **0.2.3 宿主上胶囊不再全程 403（合并 PR #11，作者 abworks-dev）。** DSH 0.2.x 不暴露 `connection.requestRejection`，只给 `connection.admit()` + webServer 传入的 Peer；插件原来只认前者，于是每次面板读都被拒、`client.js` 两次失败后隐藏。现在按顺序兜底：宿主传入的 Peer → `requestRejection`（旧宿主）→ `admit()`（新宿主）→ 都没有仍 403。安全边界不变：裸请求拿不到 peer、`admit()` 抛错或拒绝一律 403。合并前在含本地未推送提交的分支上零冲突、`npm test` 164 全绿、`verify:install` 通过；已用中文回复 PR。
- **面板会提醒你落后版本，但不会自己升级。** 插件每 6 小时查一次 npm 的 latest，落后时在面板显示「发现新版本 X（当前 Y）」和升级命令。根因：另一台机器卡在 2.24.0（latest 已 2.25.0），全程没有任何提示，直到点归档登录按钮崩在 2.24.1 才修掉的 `spawn` bug 上——`spawn` 的 `error` 事件没人接，直接结束宿主。自检只报告不自动升级：升级正在运行的插件可能崩宿主，版本号也是对外承诺，由会话里的 agent 或用户执行。联网失败/离线时静默当「未知」，不打扰。`compareVersions` 数值比较（2.10.0 > 2.9.0）、容忍前导 `v`；承诺登记在 `docs/how-it-works.md` 验证表，两条测试 + 反向验证。

- **外来条目不再猜会话，没人认领就留在队列。** 2.25.0 加的「唯一 `act` 会话兜底」把无人认领的 `author` 条目交给「恰好一个自己干活的会话」，实测把 `c3115644151/chronicle-framework-agent#134` 塞进了毫不相关的 `session-d179ace2`——拿会话数当归属判据本身就是猜，而 `?? "act"` 让几乎所有会话都算「自己干活」，兜底极易命中错误的那个。现在删掉这段兜底：没有认领、没人工作、没人接管，就谁也不给，事实留在队列与面板里等显式认领。`docs/decisions.md` 废止 D-018、新增说明；承诺表指向新测试 `an item I filed elsewhere waits for a claim instead of going to a stranger`，反向验证把 `audienceFor` 改回「猜一个会话」即红。
- **profile 的 `wakeOn` 不再被遗留覆盖层盖掉。** profile 配的是 `[author, reviewer, assignee]`，但早先切换 delivery 时 `preferenceNext` 往 `prefs.json` 塞了 `["reviewer"]`，加载时覆盖层盖过 profile，于是 author 类既不唤醒、又撞上上面的错投兜底。面板没有 wakeOn 控件，用户无从在 UI 修正。新增 `overlayPreferences(base, prefs)`：profile 给了非空 `wakeOn` 就优先，沉默时才用覆盖层；启动加载与 `applyPrefs` 写回都走它，堵住「认领一条 PR 时把旧值写回」的路径。`docs/decisions.md` 新增 D-019。

## 2.25.0

- **启动时面板不再铺别人的待办。** 页面在拿到会话 id 之前先请求一次裸状态，服务端按「实例」口径回了整机的队列，于是每个会话在刚打开时都看到那几行和自己无关的条目，等绑定完成又消失。现在会话未绑定就只写一句「会话正在绑定」，别人的条目不再列行，只给「另有 N 条在别的仓库等你认领」。
- **一条条目只占一行。** 同一个 issue 回了你、后来又被关掉，会产生两个 key（摘要不同），面板此前把同一个标题列两遍、计数也跟着虚高。现在按 `owner/name#kind:number` 去重，只留最新那条；`itemIdentity` 因此改成规范形（`splitKey` + `kind:number`），认领与去重共用同一个身份。
- **会话可以自己认领一条条目。** 新增 `inbox_claim` 工具（`item` + 可选 `action: claim|unclaim`），写进覆盖层的 `claims`，效果和面板上的「认领」一样；面板的认领仍只出现在条目级事实上。
- **自己写的条目，交给唯一那个自己干活的会话。** `role: author`、无人认领、没人工作/没人接管那个仓库的条目，此前只入队（D-014）。现在当全部会话里恰好有一个是 `act` 模式时交给它，日志写「n item(s) authored elsewhere handed to …（the only session that handles facts by itself）」；有两个以上继续等，不猜。`docs/decisions.md` 新增 D-018 记录取舍与代价。

## 2.24.1

- **点「打开登录窗口」不再把宿主一起带走。** 那是一句 `spawn(process.execPath, …)`，只挂了 `exit` 没挂 `error`；当 `process.execPath` 指向一个已经不存在的文件（App 重装、目录搬走），`spawn` 不是返回值失败而是抛 `error` 事件，没人接的 `error` 事件结束整个宿主进程——用户那台机器上看到的就是「应用无法启动或已意外停止」，`errno -4058 ENOENT`，`spawnargs: ['scripts/clear-inbox.mjs','--login','--json']`。
- **`hostRuntime()` / `signInLaunch()` / `spawnSignIn()` 三个导出函数接住这件事。** 解释器按「自己 → `DSH_NODE_EXECUTABLE` → `DSH_EXE`」挑第一个真实存在的；归档脚本按 `cwd` 解析，找不到同名文件就退到包里自带的 `scripts/clear-inbox.mjs`；两者都没有就返回原因、只写一行日志，不 spawn。`spawnSignIn()` 同时挂 `error` 与 `exit`，只结算一次；`runCommand()` 也走同一个解释器解析，解释器缺席时报 `no JS runtime at <path>` 而不是 `ENOENT`。

## 2.24.0

- **发布合同改成四条能跑的检查，不再靠点头。** `npm run verify` = `npm test` + `docs:check` + `verify:install`；`scripts/release.mjs` 在版本写进 `package.json` 之后、提交之前跑安装验证，坏包留不下提交也到不了 registry；CI 多一条同样的 job。动因：11-15 至 11-20 五天发了 83 个版本（11-17 一天 65 个），2.22.0–2.23.2 的 tarball 缺 `scripts/key.mjs` 而四道门全绿——没有一道门拆过包。
- **新增 `scripts/verify-install.mjs`。** 打包 → 空目录 `npm i <tgz>` → 按包名 `import` 并数导出 → 跑一次 `status --json`。反向验证：把 `scripts/key.mjs` 从 `files` 里删掉，它报 `ERR_MODULE_NOT_FOUND … scripts/key.mjs` 并退出 1，正是 2.22.0 起用户看到的那句。
- **`docs/how-it-works.md` 多了一张「承诺与验证」表**：十条用户可见的承诺各自指向一条具体测试或命令；表外的承诺不算承诺。
- **`docs/decisions.md` D-017** 记下这次治理取舍：为什么关卡要写进代码、为什么不设冷却期、`--skip-verify` 为何只用于验证流水线自身。
- **发布流水线里最后一处 `timeout /t` 换成了 `sleep()`**：推送重试的等待不再依赖控制台 stdin。

## 2.23.6

- **轮询时间预算只有一层，而且它在日志里说人话。** 2.23.5 放宽的是外层 `timeoutMs`，真正杀轮询的是内层：`scripts/inbox-bridge.mjs` 的 `pollSnapshot` 用 `execFileSync` 起抓取器，自带的 45 秒预算比外层短，超时只抛一句 `spawnSync … ETIMEDOUT`。现在预算是同一个数：宿主把 `timeoutMs - 5000` 通过 `INBOX_POLL_TIMEOUT_MS` 传下去，命令行单独跑时缺省 `POLL_TIMEOUT_MS = 45_000`；超时统一写成 `the poll did not finish inside 45s`，并附 `raw = { code, signal, killed }`。实跑证据：`INBOX_POLL_TIMEOUT_MS=2000 node scripts/inbox-bridge.mjs poll --json` → `{"skipped":"the poll did not finish inside 2s"}`。
- **`index.js` 的失败对象带 `raw`。** `commandFailure(error, { stdout, stderr }, options)` 现在是导出函数，回调与同步抛错两条路共用；`spawnSync` 层抛出的同步异常也会被承诺接住，而不是穿出执行器。

## 2.23.5

- **轮询不再因为时间预算被杀掉却只写一句 `Command failed`。** 默认 `timeoutMs` 45 秒 → 120 秒；超时在 `plugin.log` 里如实写成 `the poll did not finish inside 120s`。量出来的事实：两个仓库的一轮串行 `gh` 调用要 28.7 秒，45 秒的余量只剩 16 秒，63 小时里记了 91 次 `poll skipped`，平均 41.6 分钟丢一轮——通知器的沉默有一半来自这里，被一句像脚本崩了的日志盖住了。
- **`runCommand` 现在是导出函数**，随包带着一条约定测试：`timeoutMs: 400` 的 5 秒命令必须报「没在 0.4s 内跑完」（不含 `Command failed`），`process.exit(2)` 必须保留 `exitCode === 2`（收口命令自己声明的契约）。

## 2.23.4

- **别人开进我维护的仓库的 PR 与 issue，现在算我的事。** 只要仓库对我是 owner 或 admin，别人开的 PR（非草稿）与 issue 都会成为 `incoming` 事件，不必等他们指派我或 @ 我；通知写作 `[仓库里来了新 PR]`、`[仓库里来了新 issue]`。不是 owner/admin 的仓库一律不算——那里堆着的 PR 与我无关。这条能力 2.1.0 把事件收窄成「身份关系」时丢掉了，代价是 `c3115644151/dsh-inbox-bridge#10` 在仓库里躺了 16 小时：它是 `polang233` 修 tarball 缺 `scripts/key.mjs` 的补丁，一条真正的 P0。
- **判据来自仓库自己，不是「谁在轮询它」。** 每次轮询对仓库做一次 `gh api repos/<repo>`（进程内缓存），`me` 是 owner 或 `permissions.admin` 才算维护者。投递仍按条目级：先给认领这条的会话，再给在这个仓库里干活的，再给接管者。一条 PR 只报一次「等你定」，检查变红、评审状态变化都不再重复。
- **首次轮询不会倒出历史 issue。** 沿用铃铛那条时间窗：某仓库第一次被看到时，只认一天以内开的 issue；PR 不看时间窗——开着的 PR 本身就是待办。

## 2.23.3

- **装上就能用：npm 包里重新有 `scripts/key.mjs` 了。** 2.22.0–2.23.2 的 tarball 里缺这个文件，而 `index.js` 与 `scripts/inbox-bridge.mjs` 都 import 它——任何人 `npm i` 之后都会 `ERR_MODULE_NOT_FOUND`，插件根本起不来。本地一直没暴露，因为桌面配置用 Junction 直接指向源码目录，从不碰打包后的文件。修复来自 `polang233` 的 #10，只把已有的文件列进 `files`。
- **发布流水线多了一道护栏。** 新增 `scripts/packaging.test.mjs`：白名单里的每个模块，其相对 import 目标必须也被白名单覆盖；白名单不许列仓库里不存在的文件。反向验证时把 `scripts/key.mjs` 从 `files` 删掉，两条断言分别点名 `index.js` 与 `scripts/inbox-bridge.mjs`，正是这次漏掉的那个文件。

## 2.23.2

- **回音不再落进无关的会话。** 删掉 `audienceFor` 末尾的「给最近说话的会话」兜底：仓库里既没人干活、也没人接管时，条目级事实只留在队列与面板里，不注入、不唤醒。`polang233/dsh-plugin-index#527` 的回音曾因此叫醒一个和它毫无关系的 noema 会话，既开了回合又答非所问。
- **通知铃铛里的旧线程不再是新闻。** 通知流只报「上一轮之后有变动」的线程；第一次拉取没有上一轮，就只信一天以内的变动。GitHub 的 `author` reason（「你自己建了这个线程」）整条丢掉。装上插件那一刻，`Noema-Harness/noema-agent` 铃铛里积了四天、10 条会话自己开的 issue 全倒进了它——那些既不是回音也不是待办。代价写得明明白白（见 docs/decisions.md D-015）：躺了超过一天又没赶上上一轮的线程不再喊人，仍留在面板里。
- **条目可以认领了。** 面板在「没人干活也没人接管」的条目上给出「认领」按钮：认领的是这一条（`owner/name#kind:number`，不带摘要，回音变了也不失效），它的回音只送认领会话，优先级高于工作区与接管仓库；别处已认领的显示成标签，不给按钮抢。接管仓库仍是仓库级信号，不当条目开关。

## 2.23.1

- **自己开的 issue 现在也有回音。** 搜索范围补上 `is:issue author:<登录名>`：自己开的 issue 通常没有派给自己，按 `assignee:@me` 一条都搜不到——`polang233/dsh-plugin-index#527` 的复核意见因此漏了整整一天。顺手把搜索词收进 `mineSearches(login)`：去掉 `[bot]` 后缀，把 `@me` 展开成登录名。
- **第一次看到的仓库不再把最近的回复当历史吞掉。** 基线只收一天以前的变化；一天内有变动的条目照常上报（仍受每轮 6 条的限制），否则补上的搜索刚好会把新仓库里等着的回复折进基线。
- **认证服务缺失或异常时直接拒绝。** 删掉按 `Sec-Fetch-Site`/`Origin`/`Referer` 判断的兜底：宿主没有 `connection`、没有 `requestRejection`、或它抛错，一律 **403**。请求头不是凭据，本机进程可以伪造；代价是旧宿主上面板的三条路由不再应答，只有轮询与投递照常。

## 2.23.0

- **提醒方式独占「是否开新一轮」。** 面板的「处理方式」（autonomy）从唤醒判断里彻底退出：唤醒只由 delivery/wakeOn 决定，处理方式只改通知文字与 agent 的处理时机。
- **处理方式砍成真正不同的两档。** 删掉没有实际差别的「只汇报」；`act`（直接处理，默认）收到就动手，`confirm`（先确认）先做完手头的事，再把攒下的消息一起汇报、等用户反馈。
- **节奏控件变得可发现、不占空间。** 选中「主动唤醒」后按钮右侧出现上标 `⌄`，点它展开/收起「空闲多久 / 每小时」两行；平时折叠，不再多占一行，也没有独立的小标节点。
## 2.22.0

- 维护契约：AGENTS.md 重写为常驻文档，决策记录进 docs/decisions.md。
- docs:check：必需文档、版本三处一致、链接、孤岛与旧术语复活检测。
- release.mjs：一条命令完成测试、定版、market、推送与发布。
- npm 包从 1.6MB 缩到 125KB：files 改为运行时白名单。
- key 解析下沉到 scripts/key.mjs，删掉 matchesWatch 等死代码与无引用资产。
## 2.21.4

- **准入改用宿主自己的判定**：`ctx.connection.requestRejection(request)`（`inject` 里加 `connection`）。它对每条请求做 Host/Origin 栅栏并检查浏览器或 API 凭据：没有凭据的裸 `curl` 现在拿 **401**，跨源页面拿 **403**，桌面壳的 IPC 桥带着页面凭据照常通过。宿主没有这个服务时（旧版本）退回原来按请求头判断的写法。
- 三条路由共用同一个拒绝出口，日志写清是 401 还是 403（第一次与每第十次）。
- 这同时解掉了市场维护者在条目描述里补的那句「路由没有走 DSH 的访问检查」——发版后会另开 PR 请他们删掉。

## 2.21.3

- **修 2.21.2 的一个回归：桌面壳读不到状态，胶囊自己退场。** 桌面壳把页面的 fetch 走自己的 IPC 桥送进来，请求里没有 `Sec-Fetch-Site`、只有 `Sec-Fetch-Mode: cors`；2.21.2 的准入把它当成非浏览器客户端拒了，面板连续两次读失败就把自己藏起来——看起来就是「胶囊怎么又没了」。现在准入按「浏览器形状」判断：显式 `cross-site`/`same-site` 与 `Origin` 不匹配仍然 403，没有 `Sec-Fetch-Site` 但带 `Sec-Fetch-Mode`/`Sec-Fetch-Dest` 的请求放行，裸 `curl` 与脚本仍然 403。
- 状态路由在第一次读时记一行收到的请求头（`status headers: site -, mode cors, origin -, referer -`），准入下次要收紧时有据可依，而不是靠猜。
- 局限写进文档：本机进程伪造这几个请求头仍能通过；写设置依旧要每次进程启动重新生成的 token。

## 2.21.2

- **这个端口只应答宿主自己的页面。** 状态、改配置、页面日志三条路由以前对任何本地进程都开放：谁都能读走这个实例盯着哪些仓库，也都能拿到状态里那个能改设置的 token（市场收录就卡在这一条上）。现在三条都在入口处判断请求是不是宿主页面发起的——同源 `fetch` 带 `Sec-Fetch-Site: same-origin`，带 `Origin` 时必须是本端口的来源；裸 `curl`、别的标签页、别的来源一律 403。实测：不带浏览器标记的 `GET /inbox-bridge/status.json` → 403，带 `Sec-Fetch-Site: same-origin` → 200；`prefs` 无论有没有 token，缺了页面标记都是 403。
- **面板每一行改成两行。** 以前一行塞「标题 + 时间 + 角色 + 仓库」，320px 宽时标题只剩下几个字，角色标签还会压在仓库名上。现在第一行是标题与时间，第二行是角色与仓库（仓库过长用省略号），行距从 2px 收到 6px；「已投递」不再用会挤掉标题的文字徽标，改成标题变淡加悬停提示。
- **面板不再透底。** 三个主题变量都加了回退值（`--dsw-specific-menu` → `--dsw-alias-bg-base` → `#fff`），宿主没给 token 时也不会变成透明、让 composer 的文案压在行上。
- **描述换了口径，也换了长度。** README、项目页 `docs/index.html`、`locale/*.json`、`package.json`、GitHub About 全部改成一句话先说用户得到什么（「让每个会话自己盯 GitHub……」），不再复述旧模型的「订阅 / 唤醒五道门」。
- 面板截图重拍：`docs/assets/panel.png` 换成重构后的真实渲染（两行事实、接管清单、节奏控件），旧图里的「外部收件箱」「消息清理」「订阅仓库」已不存在。

## 2.21.1

- **通知只写事实，不写插件。** 以前每条通知后面跟着身份、轮询节奏、唤醒四/五道门、ack 命令、`kind: infra` 的重复规则、实例轮询的仓库清单——这些是机制，不是信息，占的却是每一轮的上下文。现在只有一行抬头加每事一行：

  ```
  【告知】 2 条 · 后台派发，不是用户提问
  - [请你评审] example-org/example-repo#23 fix: retry on flaky upload https://github.com/…
  - [CI 失败] example-org/example-repo chore: release 2.3.1 https://github.com/…
  ```

  由插件开的那一轮，抬头改成「插件为这一轮开了个回合」；队列与收口命令留在 `list` / `ack` 里。
- **每行先说要你做什么。** 方括号里是动作而不是内部类型名：`请你评审`、`CI 失败`、`CI 恢复`、`定时任务失败`、`指派给你的 issue`、`有人 @ 你`、`你的 PR 有新评审`、`你的 PR 有冲突`、`依赖告警`。编号只在 PR 与 issue 上出现（评论与告警的数字是不可点开的内部 id，不再冒充链接）。
- **不再唤醒「已经过时」的事实。** 从没送到过任何人的事实仍然不过期，但超过 48 小时的直接丢弃并在 notes 里记一行——三小时前的红构建是待办，三天前的不是。
- **归属按全体会话判断，空闲只决定何时投递。** 拥有者正在跑回合时，事实留给它，不再转手给恰好空闲的别的会话（实测中它把一条属于本仓库的 issue 叫醒了 Noema 工作区的会话）。
- 回归测试：`the notice is the fact and nothing else`、`a woken turn says so in one clause, not a page of rules`、`the ack command is still available, it is just not injected`、`each line says what is being asked of me`、`a fact about my repository waits for me while I am mid-turn`。
- **修一个把整条「自己的工作跟人走」变成静默失败的缺陷。** `fetchMyItems` 的 `--jq` 用 `.items[]` 输出，每行一个 JSON 对象，而 `ghJson` 只解析单个文档，于是四条搜索里三条直接报 `Unexpected non-whitespace character after JSON` 并被记进 notes、一条返回空——上线以来「我自己的条目」从未进过队列，两个插件市场的合并与回复也就从未到达任何会话。改成 `[.items[] | …]`，并实测搜到 `awesome-dsh-plugin#pr:16094`（已合并）、`noema-agent#pr:165` 等。
- **「有人回了你」现在也是一条新事实。** 我的条目的 key 从 `repo#pr:42:mine` 变成带摘要的 `repo#pr:42:mine:<state><merged>c<comments>`：评论数变化、合并、关闭都会改变 key，于是回音会到；同一件事不会因为反复轮询重复通知。
- **升级时不重放历史。** 新代码第一次看到某个仓库的条目、或旧 key 还没有摘要时，只记基线不报；否则一次升级会把历年关掉的 PR 全倒进一个回合。基线写入失败过一版（无新事件时不写 bookmark），已修，并加了 `MINE_BURST = 6` 的上限。
- **唤醒不再饿死队列。** 以前「等空闲窗」会提前 return，`delivery: wakeup` 下如果负责会话一直在跑长回合，一条待投事实可以永远等下去。现在唤醒只是额外动作：门没过时照常在下一次注入点交给会话，日志写 `delivered without a wakeup: <原因>`。实测 `19:22:35 delivered without a wakeup: not-idle`。
- 修两个让条目级归属悄悄失效的缺陷：`repoOf` 的缓存按对象身份做键、而读取时按会话 id 取（永远命中不了，每个事件都重新跑 `git remote get-url origin`）；工作区没有 remote 时会话的仓库为空，条目级「在这个仓库干活的人」因此匹配不上——现在缓存按会话 id，并在没有 remote 时回退到它接管的那一个仓库。
- **一条事实不再被记到两个仓库名下。** `gh run list` 和 `gh pr list` 在没有 `--repo` 时会从「当前目录」推断仓库，而轮询的工作目录是 agent 的检出目录——于是轮询第二个仓库时读到的是第一个仓库的运行与 PR，再被打上第二个仓库的名字。表现就是同一次 CI 失败同时出现在两个会话里，其中一个属于根本无关的仓库。现在两处都显式带 `--repo`（`runsArgs` / `pullsArgs`），并有测试钉住。
- 回归测试：`a wakeup that cannot happen still delivers the fact`、`an answered item is news again, an untouched one is not`、`my own items collapse into one fact each, wherever they live`、`run and pull-request reads name their repository, not the working directory`。

## 2.21.0

- **定位换了：现在是会话通知器，不是 GitHub 通知器。** 它不再回答「我账号上有什么消息」，而是回答「这个会话在 GitHub 上做的事有没有回音」——查的是这个会话自己的条目、以及它接管的仓库。结果：插件与 GitHub 账号解耦，两个共用同一账号的实例不再互相干扰。
- **接管取代订阅。** 打开工作区的第一个会话自动接管它所在的仓库，之后的会话默认不接管；面板里可以接管或释放。措辞从「订阅/取消订阅」统一为「接管/释放」，因为接管听起来是「我把这个仓库的账算在自己头上」，而不是「我在追踪一个仓库的事件」。
- **两级归属。** 仓库级事实（默认分支 CI、`recovered`、安全告警）只给接管者；条目级事实（某个 PR / issue 上的检查、评审、指派、@提及、评审意见）给在这个仓库里干活的会话——没人干活时给接管者，连接管者都没有时给最近说话的那个。一条事实只叫一个会话。
- **自己的工作跟人走。** 用搜索接口在账号能读到的范围内找我自己的条目（我开的 PR、派给我的 issue、提到我的评论），`owner/name#pr:42:mine` 这类 key 只送到我这儿，不触发仓库级动作。
- **清理固定下来，不再是一个档位。** 面板上的「消息清理」三档删掉：读过的线程一律标已读；仓库级线程（`/actions/runs/`、`/security/`、`/releases/`、`/commit/`）由接管者归档进 Done；条目级的回复留在收件箱，谁收到谁清。`sweep` 默认开启，`clear` 仍可关。
- **轮询的仓库 = 所有活着的会话接管的并集**（加实例级 `repo`/`repos`）。没人接管就不轮询，日志与面板都照实说，不再摆着没人要看的仓库。
- **顺手修的三个缺陷。** ①待投事实落盘时丢了 `repo`，回读后两道归属门空转，把它交给了恰好空闲的会话；现在落盘与回读都保留仓库，插件侧再用 key 前缀兜底。②被留下的事实用每一轮被当成「新发现」，于是一个 pending 就让归档每分钟开一次浏览器；现在只在新事实出现时才归档，失败后 30 分钟不重试。③没有 message 的失败（浏览器侧异常）被记成 `Uncaught`，现在打印真正的错误行。
- 文档按新定位重写（README / README.en / how-it-works / configuration / DETAIL），README 增加一张架构图。
- **没送到的事实不会过期。** 以前「留下待投」的事实若 6 小时内没人接手就会被当成过期丢弃；issue、评论、评审意见这类只报一次的事实因此会凭空消失。现在它们一直留在队列里，直到真的送到某个会话（投递之后的 6 小时重提窗口照旧）。
- 回归测试：`a fact that lost its repository is still routed by its key`、`a held fact does not sweep the inbox`、`a repository fact belongs to its owner, an item fact to whoever works there`、`my own items collapse into one fact each, wherever they live`、`nothing owned means nothing is polled`。

## 2.20.1

- 修复「谁来接」在多会话工作区里不可用：以前同一仓库有多个会话又没指定负责者时谁都不唤醒，而两个会话的标题与目录完全一样，面板上并列两个同名项、也没法知道谁在接。现在每个会话都带会话 id 末四位，面板标出实际会接的那一个；默认负责者改成「最近跟你说话的那个会话」，显式指定的仍然优先且不会被绕过。
## 2.20.0

- **谁来接这一轮。** 同一仓库有多个会话在看时，谁都不唤醒，直到你在面板上指定负责的那个；只剩一个会话时它自动负责。判定放在唤醒的五道门里，测试覆盖「两个会话谁都没被叫」与「指定之后只叫指定的那个」。
- **节奏可以直接调。** 面板上的「空闲多久」（1 / 5 / 15 分钟）与「每小时次数」（1 / 2 / 4）写进覆盖层，不必改插件配置。
- **定时任务说得清自己。** 由 `schedule` 触发的运行失败时标为 `[Scheduled]`，恢复时同样标为定时任务，不再和「最后一次推送失败」混成一件事。
- **评审意见本身成为事实。** 我自己 PR 上别人写的评审评论会被报出来（文件:行号 + 首行）；推了新提交、评论被代码回答之后它自动收口——GitHub 的评论没有「完成」状态，代码就是唯一的收口。
- **日志里的话要对得上。** 轮询间隔按整分钟或秒如实说（90 000 ms 是「90 秒」，不再是「2 分钟」）；`sweep --json` 回答 `ok: true` 时即使进程退出码非零也按成功记，不再误报 `sweep failed`。
## 2.19.3

- 唤醒只差「会话还不够空闲」这一步时，事件不再被注入掉，而是继续留在队列里等空闲窗口。之前的顺序是：此刻不满足唤醒条件，就把它塞进下一轮对话——于是那条消息被用掉了，唤醒永远等不到它。现在只有真的叫不动（角色不对、多人看同一个仓库、预算用完）才退回注入，纯粹的「再等一会儿」会把事件留给它本来要开的那一轮。
- 回归测试：`a wakeup that is not idle yet holds the event instead of spending it`（关掉这一条判定后立刻红）。
## 2.19.2

- 被「留下」的事件现在会先记进队列（`attempts: 0` 表示记下来了但还没告诉任何人），下一次轮询即使来源已经不再报它，也会把它重新端上来。之前 issue 与评论这类只报一次的事实，在「所有会话都正忙」的那一轮被留下之后就永远消失了——唤醒因此永远等不到它要等的那条消息。
- 这类记录也会过期：六小时后没人收到就不再当新闻，队列不会无限长。
- 回归测试：`an event held while everyone was busy reaches a later poll`（取消结转后立刻红）。
## 2.19.1

- 一件还没告诉过任何人的事不再被「来源不再报出」直接收口。issue 与评论是只报一次的事实：某个会话正忙时事件被留下，下一次轮询本来就取不到第二次，原来的收口逻辑正好把它丢掉——于是事件永远等不到那个愿意叫人的时刻，唤醒也就永远不会发生。现在只有已经投递过的 key 才会因为事实不再成立而收口。
- `wakePlan` 的 `primary` 也会写进 `runtime.json`，`doctor` 与面板读到的是同一份事实。
- 回归测试：`a fact nobody was told about is not closed by the source going quiet`（去掉判定后该用例立刻红）。
## 2.19.0

- 唤醒要先说清「谁负责」：同一个工作区里可以开多个会话，它们看的是同一个仓库，于是「这个仓库的会话」不再是一个确定的答案。现在一个仓库只有一个会话在看时，它就是负责的那个；有多个时，谁都不叫，直到你在面板里指定某一个负责（`primary`）。插件没有资格替你挑谈话对象。
- 新增第五道门：`wakePlan` 在角色、空闲、两个预算之外，先看负责关系；日志会写 `no wakeup: ambiguous`（多人看同一个仓库）或 `no wakeup: not-primary`。
- `primary` 与其它设置一样会被校验：键必须是 `owner/name`，值必须是会话 id，写错直接报出来而不是悄悄失效。
## 2.18.3

- 登录一次就够：归档结束后让浏览器自己关掉，等它真的退出（Chromium 只在退出时把 cookie 写进磁盘），而不是 1.5 秒后强杀。以前每次运行都丢掉刚登录的会话，于是看起来「才登录过又要登录」。
- 修掉文档里一句错话：GitHub 的 `user_session` 带约两周有效期，不是会话级 cookie；真正的原因是强杀进程。
## 2.18.2

- 归档再加一道行级防护：每行都按它自己的链接核对仓库，明确属于别的仓库的行一律不动；一行都认不出来时宁可什么都不归档，也不会把整个账号的收件箱带走。搜索视图的 `repo:` 限定不再是唯一保险。
## 2.18.1

- 归档只碰订阅的仓库：按仓库逐个打开 GitHub 的通知搜索视图（`repo:owner/name`），只归档这些视图里的线程。以前它选中整个收件箱，会把账号里其它仓库的通知一起归档。
- 没有订阅时不再归档任何东西（`--all` 才动整个收件箱），所以后台轮询不会替别人做决定。
- 登录窗口结束后的那次归档也带上同一份订阅。
- 登录不再一次运行后就丢：会话写在浏览器配置里，退出时落盘，下次直接可用。
- `--check` 与 `doctor` 的登录痕迹改看 `Default/Network/Cookies`（Chromium 96 之后的位置）。
## 2.18.0

- 归档不再让你去终端登录：把「消息清理」切到归档，插件自己弹出登录窗口；会话失效而选项仍在归档上时，下一次归档失败会再开一次（signInCooldownMs 默认 6 小时，防打扰）。
- 卡片里还没登录时会写「归档还没登录 GitHub」，旁边是「打开登录窗口」按钮。
- scripts/clear-inbox.mjs --check 只回答「登录了没」（没登录退出码 2）；没有 cookie 库时不启动浏览器。
- 归档起的是独立进程，宿主的轮询不会被一个二十分钟的登录挡住。
## 2.17.1

- 安全告警改成每个来源一条：一个依赖就可能带二十条开着的告警，逐条报告会把队列淹掉、把一次修复变成二十条通知。现在一条里写明条数、严重度分布和涉及的两三个包名，修完最后一条自动收口。
- `code-scanning` 读不到时不再复述 gh 那句误导性的 `admin:repo_hook` 提示，改为指出真正需要的 `security_events` 权限。
## 2.17.0

- 新命令 `doctor`：逐项自检身份（App 安装令牌一小时过期，过期时这里直接 fail）、订阅的仓库是否可读、每个仓库上次轮询离现在多久、队列积压与过期投递、归档登录是否还在。有 fail 时退出码 1，适合放进脚本。
- 新命令 `explain <key>`：回答「这件事走到哪一步了」——没被报出、被 `roles` 挡住、仓库不在订阅里、在等你这一轮、已投递还在重提窗口里，或者已经收口。
- 事件来源多了两类：开着的 Dependabot 与 code scanning 告警（每个来源一条，带条数与严重度分布，修完最后一条后下一次轮询自动收口）；我作为作者或指派人的 PR 与基分支冲突或落后。仓库没开 Dependabot、或令牌没有 `security_events` 权限时只记一笔，不会跳过整次轮询。
- 干净的 PR 的 key 不变，新增的合并状态不会让已投递的事实重新提醒。

## 2.16.4

- 商店与设置页里的简介还写着「空闲时不发请求」，而 2.16.2 起唤醒模式必须空闲取数才能叫醒你。改成按模式说明：为唤醒服务的空闲取数只在能开轮的模式里发生，默认的只注入模式空闲时依旧不发任何请求。
## 2.16.3

- 修掉一处会静默丢掉订阅的配置缺陷：页面覆盖层与 profile 各自改一个键，两者偶尔会互相矛盾（页面选过 `quiet`，profile 里写着 wakeup 用的角色）。旧逻辑因此拒绝整份覆盖层并静默丢弃，连页面上订阅的仓库一起消失，队列从此只读工作目录那一个仓库。现在只让不生效的那个键闲置，启动行会说明；覆盖层真被拒绝时也会写一行 `overlay ignored: …`，不再无声。
- 这个缺陷是「回合空闲也轮询」上线后暴露的，一并加了回归测试：覆盖层里的仓库必须仍然生效。
## 2.16.2

- 补上主动唤醒缺的最后一环：此前空闲时不轮询，而空闲正是唤醒的唯一时机，于是这个模式几乎永远等不到机会。现在 wakeup 下空闲也按 intervalMs 取数，quiet 仍然不读——白付的钱只付给能开轮的模式。
- 唤醒的路由补了端到端测试：事件带着仓库，只有工作区指向该仓库的会话会被唤醒，其它会话连通知都收不到。
- 通知与文档按模式分别说明「空闲时是否访问来源」，README 安装一节补上 npm 路线。
## 2.16.1

- 发布到 npm（pm i dsh-inbox-bridge），README 加 npm 徽章。
## 2.16.0

- 回合进行中的轮询间隔默认值从 10 分钟改为 1 分钟：CI 跑完一两分钟内就能进上下文，赶在 agent 还没走远时返工。仍只在回合内轮询，空闲不发请求；需要更快可以改 intervalMs（下限 5 秒）。
# Changelog

Format: keep a short entry per released version. Dates are UTC.

## 2.15.3

- 为插件市场准备：新增 screenshots.json（指向 docs/assets/panel.png）与 180px 方形图标 docs/assets/icon-180.png，便于目录与商店类市场展示卡片与截图。
## 2.15.2

- 修掉「几小时前的旧条目一直挂在待处理里」：每次轮询都对比上一次的结果，某个 key 这次不再被报出来（检查变绿、PR 合了、issue 关了），说明这条事实已经不成立，直接收口。队列里只留此刻仍然成立的事。
- 已经投出去而没人收口的条目，6 小时后最多重提一次，再之后就沉默，不再无限循环地回到列表顶部。
- 胶囊上的数字只数还没投出去的条目；已投递的在列表里带「已投递」标记，不再点亮角标。
- 新增 closeResolved() 纯函数，配三个单测：关闭陈旧事实、不碰没轮询到的仓库、只重提一次后沉默。

## 2.15.1

- 文档补上「为什么需要它」：说明插件想解决的问题——CI 与评审发生在对话之外，agent 看不见，等发现时已过最佳时机；装它的意义是让 agent 像维护者一样盯着仓库。README 中英、市场详情页与插件市场里的简介都改成这个说法。

## 2.15.0

- 插件在会话进行中装载时立刻接管并轮询：以前只登记不排程，重载后整轮都不取数，面板里的「上次轮询」会停在重载之前。
- 面板不再自己关闭：指针从胶囊移到面板、或点进输入框时，计时器先复查指针位置；失焦到面板内部也不收起。
- 消息清理合并成一档三态（关闭 / 已读 / 归档），一个选择同时决定标已读与归档。
- 订阅支持整条仓库链接：https://github.com/owner/repo、…/repo.git、git@github.com:owner/repo.git 都按 owner/repo 处理；输入框独占一行，不再被仓库名挤掉。
- 每个按钮加了悬停说明；胶囊图标在有未处理事件时显示蓝点。
- 修复桌面应用里轮询一直失败的两处：插件进程内跑子命令时用的是宿主二进制，只有设置 `ELECTRON_RUN_AS_NODE` 才会像 node 一样执行；`--repo a,b` 现在按两个仓库处理（以前被当成一个非法名字，整次轮询失败）。

## 2.14.0

- 归档所用的浏览器在 macOS 与 Linux 上也能找到（Chrome、Edge、Chromium、Brave）；找不到时列出的候选名会写进错误信息。
- CI 改为三平台矩阵（Ubuntu、Windows、macOS），市场索引的校验单独一个任务。
- 新增项目主页（`docs/index.html`）与市场详情页（`docs/DETAIL.md`、`docs/DETAIL.zh.md`）；README 补了截图、徽章与市场索引地址。
## 2.13.1

- 修复：面板里改完设置后返回的状态漏掉了会话 id，于是订阅列表在刷新前显示为空。
## 2.13.0

- 面板文案：`可唤醒` → `主动唤醒`；`清理范围` → `消息清理`，从三选一改成两个开关（已读 / 归档）。
- 清理只作用于订阅的仓库：去掉 `clear: "all"`（清整个账号），旧配置里的 `all` 按 `repo` 载入，CLI 也拒绝 `--clear all`。
- 订阅按会话保存（`prefs.sessionRepos`）：每个会话默认只订阅自己所在的仓库，可自行增减；卡片里可输入 `owner/name` 手动添加，实例的轮询集合随之扩展。
## 2.12.2

- 通知首行的身份段多了一个冒号（`读取身份：本机 gh：`），去掉。
- README 的示例通知与 `scripts/github-inbox.mjs` 的实际输出对齐（`review requested from you`，不再意译）。
- README「界面」一节的清理范围改回 `订阅的仓库`，与面板一致。
## 2.12.1

- README 与面板文案改成陈述句：先说它是什么、读什么、什么时候注入，不再用比喻解释行为。
- 面板标签改为直述：提醒方式（仅注入 / 可唤醒）、清理范围（不清理 / 本仓库 / 整个账号）、身份 / 订阅仓库 / 上次轮询。
## 2.12.0

- 卡片里能直接改三件事：提醒方式（只排队 / 有事开轮）、清理强度（不碰 / 标已读 / 整个账号，以及归档到 Done）、订阅哪些仓库（退订一个，或把当前会话的仓库加进来）。
- 这些改动记在插件自己的覆盖层 .work/inbox-bridge/prefs.json，不写回宿主配置；优先级是页面 > profile > 默认，卡片上的「恢复配置」一键退回。
- 改动走同源 GET /inbox-bridge/prefs，带每次启动重新生成的 token；宿主的资源只应答 GET/HEAD，所以参数走查询串。

## 2.11.2

- 浮层底部改成三行标签（读取 / 订阅 / 上次同步）加一行动作。之前仓库名被印了两遍——一次作为说明、一次作为值，看起来像重复。会话的仓库不在订阅里时，订阅那行标出订阅的是什么、并且不再显示一个没有意义的上次同步。

## 2.11.1

- 胶囊回到它原来的位置：`conversation.composer.dock`（输入框下方那行状态，和「N 轮 · N tok/s」同一行）。这个槽位声明为 `scope: session`，注册时通过 `inject: (sessionId) => …` 就能拿到会话，所以按会话显示不必换位置。

## 2.11.0

- 状态行改成按会话显示：挂到宿主的 `conversation.input.dock`，由槽位把 `sessionId` 交给插件，页面每次取数都带上它。切到别的会话，看到的是那个会话的仓库与角色，不再永远是同一个仓库。
- 会话的仓库不在订阅列表里时，浮层直接说明「此会话的 owner/name 不在订阅列表」，而不是给出一个看起来像「一切安静」的空列表。
- 位置从自造的 `conversation.composer.dock` 换到宿主自己的输入区 dock，字号与间距因此与旁边的统计信息同源。

## 2.10.6

- 客户端半边在 `apply` 前声明 `inject: ["slots"]`。服务是显式申请的：少了这一句，`ctx.slots` 在注册时就抛错，整行从未注册，页面里什么都没有——宿主也不会为此报错。
- 页面诊断改走 `GET /inbox-bridge/client-log?m=…`。宿主的路由只应答 GET/HEAD，之前用 POST 上报一律 405，所以「模块没跑」与「跑了没画出来」在日志里无法区分。

## 2.10.5

- `exports` 里补回 `"./package.json"`。宿主按 Node 的解析规则读插件的 manifest 才能发现 `dsh.client`；`exports` 一旦存在却没列 manifest，解析会直接抛错，客户端入口于是被安静地跳过——页面里既没有胶囊，也没有任何一条错误。所有内建客户端包都导出了这份 manifest。

## 2.10.4

- 客户端模块在导入 React 之前就先报一声，导入之后再报一次（含 React 版本与 portal 能力）；React/react-dom 的模块形状（本体还是 { default }）两种都接受。之前一旦导入失败，整行会毫无痕迹地消失。

## 2.10.3

- 客户端模块在加载的第一行就向 Host 报告自己已经执行（连同 React 版本），用来区分「模块没跑到」和「跑了但没画出东西」。这两种情况以前在日志里长得一样。

## 2.10.2

- 胶囊外面加了一层兜底：渲染出错时它退化成只有图标和名字的胶囊，并把原因写进 plugin.log，而不是整行凭空消失。

## 2.10.1

- 挂载时的那次诊断上报改成不会抛错的写法，并且先记一行 client: mounted。它原本写在挂载 effect 里：一旦读取容器信息出错，React 会把整行连同胶囊一起卸载——这正是「刷新后状态行里什么都没有」的一种可能。

## 2.10.0

- 状态行里的胶囊改成宿主自己的度量：字号、行高、内边距、圆角和颜色都取 StatsPills 用的那几个值，所以它和旁边的轮数、token 统计看起来是同一行里的东西，而不是外挂上去的按钮。
- 浮层改用宿主菜单的外观：--dsw-specific-menu 表面、磨砂、--dsw-elevation-prominent 阴影、标题下的半像素分隔线、右对齐的数字列表——也就是统计面板那一套，不再自造白底卡片。
- 悬停就打开（120ms），移开就收起（200ms）；点一下可以按住，再点一下收起，Esc、点别处也会收。
- 位置改为按胶囊实测矩形计算并夹在视口内：宿主的 nchor() 回退链在插件里复现不完整，照抄会把面板拉成满屏。
- 面板高度按胶囊上方的实际空间收窄，空间不够时内部滚动，不会顶出窗口。

## 2.9.1

- 卡片默认更宽（380px，窄屏按视口收），底行各项不再从中间断行。
- 没有标题的事件不再把整条 key 当标题：按 key 说的是什么显示「PR #23 · reviewer」「Issue #3 · author」「run 4394…」。

## 2.9.0

- 状态行只留一个胶囊：状态点、计数、标签。宽度不够时截断，不折行，也不再和 DSH 自己的状态行抢空间。
- 鼠标移上去就浮出清单，不用点赞开；点空白处或 Esc 收回，也可以点住固定。
- 清单改成挂在自己建的全屏浮层里。状态行的容器常带 overflow: hidden，面板留在那一行里会被裁掉——窗口一窄或两侧边栏一开就看不见。
- 位置按胶囊的真实矩形算：卡片底边贴着胶囊上方，横向越界会拉回视口内，高度不超过胶囊上方的空间。
- 每次打开都量一次几何，窗口大小或侧边栏变化后仍贴合。
- 新增 POST /inbox-bridge/client-log：页面首次挂载时上报容器尺寸，写进 plugin.log，方便排查位置问题。
- 角色与仓库的显示名改由 Host 下发（status.labels），客户端不再自己写中文词表。

## 2.8.4

- 清理命令需要登录时会明确说出来：clear-inbox --login 等满二十分钟仍在登录页时以退出码 2 结束，不再假装「收件箱已空」；插件看到退出码 2 会记一行「需要一次性登录」，而不是当成崩溃。

## 2.8.3

- 卡片头行右侧多一个「打开收件箱」，直接跳到 GitHub 的通知收件箱；行悬停有底色，每条事件右侧显示相对时间。

## 2.8.2

- 状态行改成紧凑胶囊：只显示状态点、待处理数量和一个箭头，窄窗口下只截断不折行。详情改成浮在输入框上方的卡片，有遮罩、Esc 可关，不再把宿主的状态行挤成一条窄缝。
- 卡片里每条事件带仓库短名、角色标签和相对时间；鼠标移上去有高亮。为空时不再重复两遍「没有待处理的事」。

## 2.8.1

- 修掉「每次都要重新登录」：之前启动的浏览器被直接杀掉，profile 里的会话根本没落盘；现在先让它自己关（Browser.close），再清残留进程。
- 页面那条状态路由加了低频读日志（首次与每十次一次，带 origin），用来确认页面确实在取数据。

## 2.8.0

- 新增视觉入口：输入框上方一行显示「几条在等 / 没有待处理的事」，点开是清单（谁、哪个仓库、什么时候同步的）。只读，不占对话，拉不到数据就整行不显示。
- 页面数据走同源命名路由 GET /inbox-bridge/status.json（ctx.webServer 注册，只读、无凭据、无第二个端口），内容与 status 命令一致。
- uildUiPayload 成为可测的纯函数：截 20 条未收口事件、按时间倒序、done 不进页面。

## 2.7.1

- 启动日志写明是否在归档收件箱（sweep events），和 clear 并列，免得要靠猜。

## 2.7.0

- 新增 sweep：抓到东西的回合里顺手把通知归档进 Done；空回合不跑，所以安静时零成本。
- 新增 scripts/clear-inbox.mjs：GitHub 没有 Done 的公开接口，所以它用一次自带浏览器会话完成归档，跑完自己关掉。先 --login 登录一次，之后全在后台跑；--dry-run/--json 可查可脚本化。
- 插件把 sweep 的结果写进日志（swept the notification inbox: archived N thread(s)），失败也只记一行，不影响投递。

## 2.6.1

- `runtime.json` 与启动日志里写明 `clear` 的范围：清理是默认行为，看不见就等于不存在。

## 2.6.0

- 轮询读过的通知线程会被标为已读，未读角标不再只增不减。`clear` 控制范围：`repo`（默认，只清盯着的仓库）、`all`（整个账号）、`off`（不碰）。
- GitHub 没有“完成”的公开接口：REST 只有 `PATCH /notifications/threads/{id}`，标记的是已读，收件箱历史保留。
- CLI 增加 `--clear off|repo|all`，输出里报告清掉了几条。

## 2.5.0

- CI 不再只看默认分支：我自己开的 PR 所在分支也会被读，分支上的失败同样会成为事件；别人分支上的失败仍然不打扰。
- 为此 gh run list 改为一次抓全部分支（上限 40 条），再按「默认分支 + 我的 PR 分支」过滤。

## 2.4.2

- 启动日志与通知里的轮询间隔改成可读写法：不足一分钟显示秒（poll every 20 秒），不再出现 poll 0 min。

## 2.4.1

- 修复 2.3.0 引入的读取缺陷：多仓库状态文件被当成单仓库状态读回，于是每次轮询都从空的 已见 列表开始，lastRun 也每次重算。表现为旧的红运行反复被当成新事件、恢复通知无法触发。现在读回整个文件再按仓库取分片，并加了回归测试。
- 测试清理在 Windows 上遇到仍被占用目录时会重试，不再偶发 EBUSY。

## 2.4.0

- README 改成产品向叙述：讲它替你挡住什么、你会看到什么、默认有多安静；版本变更、配置全表、已知边界不再堆在首页。
- 新增两份深入文档：[如何工作](docs/how-it-works.md)、[配置与命令](docs/configuration.md)，`README.en.md` 同步改写。
- 通知里的收口命令默认带上插件自身的绝对路径，新装用户照抄即可执行（以前是个裸命令）。
- 命令行帮助与 `list` 脚注不再引用宿主项目的 npm 脚本写法。

## 2.3.1

- 一次轮询失败会在 `plugin.log` 里留一行 `poll skipped: <reason>`。以前它和「收件箱是空的」长得一模一样。
- 新增 `debug` 开关（默认关）：打开后 `plugin.log` 记录每个边界事件（会话注册、回合开始/结束、用户消息、每次轮询的进出），用来判断是没触发还是触发后没结果。

## 2.3.0

- `repos`：一个实例订阅一组仓库。队列共用，状态按仓库分片（`state.json` 的 `repos`），事件 key 带仓库前缀 `owner/name#…`——同一个 PR 号在不同仓库是两个事件。
- `--repo` 可重复、`INBOX_REPO` 接受逗号或空格分隔的列表；`status` 逐个仓库显示上次轮询的身份、耗时与事件数。
- 2.0/2.1 的旧单仓库状态文件按它上次轮询的仓库自动收编，不会把历史事件重发一遍。
- 启动时写一行日志（注册的会话数、回合内轮询间隔、投递方式、仓库），装完能直接确认插件活着。

## 2.2.0

- 轮询改成跟回合走：回合开始一次、进行中每 `intervalMs` 一次、结束一次；空闲时不轮询、不留下定时器。`intervalMs` 因此从「固定轮询间隔」变成「回合内间隔」，默认 45 秒 → 10 分钟。
- `wakeup` 重做为可审计的四道门：`wakeOn` 角色白名单（默认空 = 永不唤醒）、`wakeAfterIdleMs`（默认 15 分钟）、`wakesPerHour`（默认 2）、每会话 `maxConsecutiveWakes`。每次唤醒写 `woke <session> because <role>:<key>`，被拒时写 `no wakeup: <why>`。
- 删掉唤醒文案里那句不存在的空闲承诺：现在文案复述的是同一个判断所用的规则。
- 新增 `status` 子命令：仓库、身份、角色、投递方式、队列计数、上次轮询（身份 / 耗时 / 事件数），只读本地文件。
- `.work/inbox-bridge/runtime.json` 记录插件本轮生效的配置，`status` 因此能看到插件真实生效值而不是默认值。
- 仓库状态里记下 `lastPoll`：谁读的、多久、几个事件。
- 首次轮询只按分支当前状态报一次：新工作区的第一次 poll 不再把窗口里几天前的红运行逐个翻出来。
- 删掉 Windows 通知弹窗与 `--no-toast`：通知只走 DSH 会话。
- 环境变量统一为 `INBOX_REPO` / `INBOX_GH` / `INBOX_IDENTITY_*`。
- 文档重写为按定位叙述（运输层通用、来源当前只有 GitHub），不再讲项目来历。

## 2.1.0

- 新增 `identity`：poller 以某个身份读 GitHub（本机 `gh` 登录，或 App 安装令牌），并从身份推导每条事件的角色。
- 新增 `roles`：本机只接受哪些角色（`author` / `reviewer` / `assignee` / `mention` / `ci`）；空数组表示全部接受。
- 事件按角色过滤：别人欠的评审、别人作者的 PR 失败不再变成我的通知；`REVIEW_REQUIRED` 单独不再成事件，只有**我被请求评审**才提醒。
- 事件 key 带角色段（`pr:131:author:…`、`comment:6885266487:mention`、`issue:150:assignee:…`）；`repo` 与 `role` 写进每条事件，投递侧不再从会话 cwd 猜。
- 修复：只 ack 真正投出去的 key，之前没投出去的事件会被误标 `delivered`，因此永远不再重投。
- 修复：`delivery: wakeup` 的通知文案不再承诺「长时间没人发言才开一轮」——当前没有空闲门槛，文案改为如实描述。
- App 身份跳过 `/notifications`（App 没有用户收件箱，该接口返回 403），只读仓库状态。
- 新增 `ROADMAP.md`；README 明确定位：运输层通用、来源层当前只有 GitHub。

## 2.0.4

- 描述以「队列 + 回合边界投递」为主语，轮询只作为采集实现写进「工作原理」：2.0.0 之后的产品语义是事件收件箱，不是“轮询一个外部来源”。

## 2.0.3

- 统一对外描述：插件只读 GitHub（CI、PR、issue），不再宣称“任意外部来源 / 邮件 / 本地命令”；标题、描述、README 与市场索引使用同一句话，版本与用例数同步。

## 2.0.2

- PR 事件摘要只看“需要你处理的状态”（失败检查 + 评审决定）：进行中/成功完成的检查不再进入事件 key，同一个 PR 在检查跑完前不会反复触发通知与唤醒。

## 2.0.1

- 轮询直接抓取仓库的 open issues：GitHub notifications 只覆盖你订阅的线程，别人新开的 issue 以前会被静默漏掉（#156 / #152）。

## 2.0.0

- Breaking: `wake` became `delivery` (`quiet` by default). A notice now only queues for the session's next turn; `wakeup` opts into opening a turn, bounded by `maxConsecutiveWakes` and reset by any human-authored message. The old `wake` key fails loudly instead of changing behaviour silently.
- Notices only go to sessions whose workspace `origin` matches the watched repository, so an idle session in another repository no longer receives this repository's CI.
- PR event keys no longer contain completion timestamps: an unchanged check set no longer mints a new key on every poll and re-reports the same PR.
- The "no repository to watch" reminder only reaches sessions that cannot name a repository themselves.

## 1.5.1

- Fix: wake messages now hand the whole message to `followup()` and `inject()`, so the session log keeps `role` and the conversation can be reopened.

## 1.5.0

- Wake one idle session (configurable) with `followup()` instead of only injecting context.
- Poll every 45 seconds by default instead of 120 seconds.

## 1.4.0

- Standalone project: plugin, CLI and GitHub collector ship as one package.
- Three-state bookkeeping (pending / delivered / done), resurfacing after six hours, and automatic closing of resolved failures.
