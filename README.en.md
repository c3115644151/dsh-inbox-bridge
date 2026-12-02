# GitHub inbox

[![CI](https://github.com/c3115644151/dsh-inbox-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/c3115644151/dsh-inbox-bridge/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-inbox-bridge?logo=npm&label=npm)](https://www.npmjs.com/package/dsh-inbox-bridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Market index](https://img.shields.io/badge/plugin%20market-index.json-2f6feb.svg)](https://c3115644151.github.io/dsh-inbox-bridge/index.json)

English | [中文](README.md)

`dsh-inbox-bridge` is a DSH plugin that gives each session its own GitHub notifier. It watches **what this session did on GitHub and whether that came back**: your pull request failed its checks, received a review, the issue assigned to you moved, a comment mentioned you. What it finds becomes one notice at the session that should act on it — and when the session is idle and the fact matters, it opens a turn itself.

It does not track "what is in the GitHub account". It tracks "did what my agent did get an answer", so it is decoupled from the account: several sessions on one account each receive their own.

<p align="center">
  <img src="https://c3115644151.github.io/dsh-inbox-bridge/assets/panel.png" width="300" alt="The panel: what is waiting, how patient a wakeup is, and which repositories this session owns">
</p>

## Why it exists

When an agent writes the code, the repository does not move in step with the conversation. A CI run takes minutes to half an hour; meanwhile the agent is editing something else and does not observe the failure. A review arrives, an issue is taken up, and nothing handles it. By the time it is read, the moment to act has passed.

The plugin assigns that loop to the agent: once per turn it reads the sources and puts the facts that concern this session into the context. Product work and repository upkeep therefore stop interrupting each other, and the agent keeps the repository in shape as a maintainer does, without relying on the user looking back.

That is also why it only reads: its job is to inform the agent. The work happens in the agent's own turn, not in the background on the user's behalf.

## What it does

- **Relevance is decided by identity.** It queries as the `gh` login (or a configured App identity) and keeps only facts where this account is the author, reviewer, assignee or mentioned party; failures in someone else's pull request and changes in unrelated repositories never enter the queue. Those facts are queued only for **repositories this machine can answer**: when no session works in the repository and no session has taken it over, a search hit is recorded and not queued, and the poll reports how many were ignored.
- **Items in a maintained repository belong to the maintainer.** When the repository is owned or administered by this account, pull requests and issues opened by others are matters the maintainer is expected to see, without waiting for an assignment or a mention. Repositories this account does not maintain are excluded.
- **Own work is reachable anywhere.** Beyond the current repository it searches everything the account can read: pull requests opened elsewhere, assigned issues, comments that mention this account; the answers go to the session that is working. A key carries a state digest (open, merged or closed, with comment count), so a reply is reported again; the first poll records a baseline instead of replaying years of closed pull requests.
- **A repository must be taken over before its repository-level facts arrive.** The first session in a workspace takes over the repository it points at; after that, repository-level facts (default-branch CI, security alerts) belong to that session. The takeover can be added or released by hand, and one repository may have several owners.
- **Two tiers of ownership.** Repository-level facts go to the owners; item-level facts (one pull request, one issue) go to the sessions working in that repository. When both apply, one fact reaches one session.
- **Polling follows turns.** Once when a session starts, every minute while a turn runs, once when it ends; an idle session issues no request. With `delivery: wakeup` it also reads on the same interval while idle.
- **Security and merge state are included.** Open Dependabot and code-scanning alerts, and a pull request of this account that conflicts with or falls behind its base branch, carry the same weight as a CI failure.
- **Scheduled runs are reported separately.** A failure of a `schedule`-triggered workflow is labelled as scheduled rather than merged with the last push failure; a review on this account's pull request reports the review itself, and closes once a new commit answers it.
- **Threads that were read are marked read.** Fixed behaviour, with no switch: the poll marks the threads it read as read in the same `gh` call, so they are not reported twice. There is no browser window and no sign-in, and only the repositories this instance owns are touched. **This requires the `notifications` scope on the `gh` token** (`gh auth refresh -h github.com -s notifications`; `doctor` reports whether it is present). The corresponding row on the panel's first screen offers a one-click fix: the Host starts the device flow and shows the code; when the panel closes as focus moves and is reopened, the same code is available again, and a repeated click does not start a second flow.
- **Delivery goes into the context; a turn is opened only when required.** By default a notice arrives at the next step of the running turn (`inject` neither wakes the driver nor interrupts the tool loop), so a session that works continuously still receives it. With `delivery: wakeup`, a turn is opened only when a `wakeOn` role matches, the session has been idle for 15 minutes, the per-session streak is below three, and the hourly budget has room; otherwise the fact is delivered at the next injection point of the current turn. Delivered facts are marked `delivered`, and an unhandled one is reminded once after six hours.
- **The session decides how to handle a fact.** "Handling" has two modes: act now (the default, act as soon as a fact arrives) and confirm first (finish the current work, then report the collected facts together and wait). The setting changes neither delivery nor whether a turn opens.

## What you will see

At the top of a turn, one line per fact and nothing else:

> 【告知】 2 条 · 后台派发，不是用户提问
> - [请你评审] example-org/example-repo#23 fix: retry on flaky upload https://github.com/…
> - [CI 失败] example-org/example-repo chore: release 2.3.1 https://github.com/…

The bracket is what it asks of you; then the repository and number, the title, the link. Others you may see: `CI 恢复`, `定时任务失败`, `指派给你的 issue`, `有人 @ 你`, `你的 PR 有新评审`, `你的 PR 有冲突`, `依赖告警`, `代码告警`.

**The notice carries no plugin mechanics**: no credential line, no poll cadence, no wakeup rules, no ack command — those live in configuration and documentation, and in a context window they are only cost. For the queue or a manual close: `inbox-bridge.mjs list` / `ack --done -- <key>`.

## How it works

<p align="center">
  <img src="docs/assets/architecture.png" width="640" alt="How a session, the plugin, the collector and GitHub relate">
</p>

Three boundaries: **GitHub is read-only** (queried as your identity, never changed); **the plugin only knows and decides when to speak**; **the work happens in the session's own turn**. Polling follows turns, facts are routed by tier, and only the session that owns one is woken.

## The panel

The status row under the composer carries a chip: when something is waiting, a blue dot appears on the icon and the count follows. Hovering it opens a panel with:

- the events: role, repository, title (link), time;
- the identity and the last poll;
- two controls: delivery (queue only / may wake — selecting "may wake" reveals a `⌄` on the button that opens the rhythm rows) and how the session handles its facts (act now / confirm first), plus the repositories this session took over (paste a repository link or type `owner/name`; `×` releases).

Each control explains itself on hover. Changes apply immediately and are stored in `inbox-bridge/prefs.json` under the state root; they do not rewrite the DSH plugin configuration, and a reset returns to the configured values. The panel is per session: switching sessions shows what that session took over and what would reach it.

## Install

You need DSH and a `gh` that is already logged in on this machine (`gh auth status` should pass). Windows, macOS and Linux are supported.

**From the plugin market** (DSH's Plugins → Discover): add an index source with the address

```text
https://c3115644151.github.io/dsh-inbox-bridge/index.json
```

GitHub inbox shows up in the list; install it and it works.

**From source:**

```powershell
git clone https://github.com/c3115644151/dsh-inbox-bridge
dsh plugin add ./dsh-inbox-bridge
```

**From npm** (the profile needs to run pnpm):

```powershell
dsh plugin add dsh-inbox-bridge
```

All three install the same package; the version is on [npm](https://www.npmjs.com/package/dsh-inbox-bridge).

After installing, set the working directory `cwd` in the plugin configuration. The repository and the identity are read from that directory's `git remote` and from `gh`; there is nothing else to fill in.

To see what it can actually see: `node scripts/inbox-bridge.mjs doctor` checks the identity, repository access, the last poll and the queue; when something did not reach you, `node scripts/inbox-bridge.mjs explain <key>` shows where it stopped.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `cwd` | DSH process directory | Where state lives; the starting point for inferring repositories |
| `repo` / `repos` | `[]` | Instance-level ownership: these `owner/name` are watched no matter which session. Usually empty — session ownership joins in automatically |
| `delivery` | `quiet` | `quiet` only delivers at the next step; `wakeup` may also open a turn when the session is idle (otherwise the notice is delivered as usual) |
| `wakeOn` | empty | Role whitelist for waking under `wakeup`; empty means it never wakes |
| `clear` | `repo` | Mark the threads it read as read: `repo` / `all` / `off`. Never touches what it did not read |

Full settings, command line and state files: [settings and commands](docs/configuration.md).

## Boundaries

- **Read-only.** It does not merge, comment, or change a repository.
- **It does not open a conversation by default.** Only with `delivery: wakeup`, a matching `wakeOn` role, a long enough idle window, and budget left; any gate that fails falls back to queueing.
- **One fact wakes one session.** It does not arbitrate concurrent work: one pull request never wakes two sessions, but two agents already acting on it are beyond it.
- **No browser, no sign-in.** A read thread is cleared with `PATCH /notifications/threads/<id>`, in the same `gh` call that reads the inbox; the token needs the `notifications` scope, and `inbox-bridge doctor` says so. GitHub's web "Done" has no public endpoint, so the plugin does not chase that state: for a poller, read and done are the same thing — neither comes back in the unread feed.
- **It only touches the repositories it owns.** It clears the threads it read through its own ownership, and leaves the rest of the account alone.
- **State is local, and it does not live in your project.** It goes to the plugin's own root (`$DSH_HOME/inbox-bridge`, overridable with `INBOX_STATE_ROOT`) and is not synced across machines, so a read-only, synced, or another-account workspace cannot break it.

## More

- Ownership rules, polling, state machine and known limits: [how it works](docs/how-it-works.md)
- Every setting, the command line, identity and roles: [settings and commands](docs/configuration.md)
- Version history: [CHANGELOG.md](CHANGELOG.md)
- What comes next: [ROADMAP.md](ROADMAP.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)