/**
 * Inbox bridge for DeepSeek Harness.
 *
 * Owns: polling one external source on an interval, naming the events it found,
 * and delivering them to agents whose session workspace is connected to that
 * source, remembering what was delivered so the same notice is not injected
 * twice. Delivery is not the end: the agent must mark an event done (config
 * `ackHint`; the notice repeats it verbatim); if it stays delivered for
 * `resurfaceMs` the notice comes back once.
 *
 * Delivery is passive by default (`delivery: "quiet"`): an event is only queued
 * for an agent's next turn (`inject`), never opens a turn on its own, so the
 * user decides when notices enter the conversation. `delivery: "wakeup"` also
 * opens one turn per poll with `followup`, bounded by `maxConsecutiveWakes` and
 * reset by any human-authored message. Polling never interrupts a running tool
 * loop: a poll that hits a running agent is held (no ack) and retried when the
 * run goes idle. Does not own: fetching the source (the configured poller does)
 * or the meaning of "handled" (the ack command decides).
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseOauthScopes } from "./scripts/github-inbox.mjs";
import { repoOfKey, splitKey } from "./scripts/key.mjs";
import { stateRootFor } from "./scripts/state-root.mjs";

export const name = "inbox-bridge";
/**
 * `agents` is required — without them there is nothing to deliver to. `webServer`
 * is optional: it carries the status route the Web page reads, and a composition
 * without it (a terminal-only run) still polls and delivers, just with no visual
 * surface.
 */
export const inject = { agents: true, connection: false, webServer: false, tools: false };

/** The bridge CLI that ships with this plugin; commands run it, not a project copy. */
const CLI = fileURLToPath(new URL("./scripts/inbox-bridge.mjs", import.meta.url));

/** Where the plugin asks which version is current. Overridable for offline tests. */
export const UPDATE_URL = "https://registry.npmjs.org/dsh-inbox-bridge/latest";
/** How often to re-check (six hours); cheap, and a running host must not be upgraded mid-turn. */
export const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;
/** The version this copy was published as, read once from its own manifest. */
export const SELF_VERSION = (() => {
  try {
    const value = JSON.parse(readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8"));
    return typeof value?.version === "string" ? value.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * Compare two dotted versions numerically. Returns -1/0/1, or null when either
 * side is not a clean `major.minor.patch` (prerelease suffixes are ignored for
 * the comparison itself — a stable release is what "latest" names). Kept pure so
 * the "are we behind?" decision is testable without a network.
 */
export function compareVersions(a, b) {
  const parse = (value) => {
    if (typeof value !== "string") return null;
    const m = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(value.trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] < right[i]) return -1;
    if (left[i] > right[i]) return 1;
  }
  return 0;
}

/**
 * The update hint for the panel, or null when this copy is current or the two
 * versions cannot be compared. `command` is a sentence to paste into a session —
 * upgrading a running DSH plugin is an agent action (plugin_manager / pnpm), not
 * something a web page can safely do, so the plugin only reports, never applies.
 */
export function updateNotice(current = SELF_VERSION, latest = null) {
  if (typeof latest !== "string" || !latest) return null;
  if (compareVersions(current, latest) !== -1) return null;
  return {
    current,
    latest,
    behind: true,
    command: `请升级 dsh-inbox-bridge：当前 ${current}，最新 ${latest}。用 plugin_manager 安装 @dsh-inbox-bridge@${latest}（若提示已安装，先 remove_bundle 再装）。`,
  };
}

/** Ask the registry for the published version; any failure is a silent "unknown". */
export async function checkLatestVersion({ fetchImpl = fetch, url = UPDATE_URL, timeoutMs = 8_000 } = {}) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, { signal: controller.signal, cache: "no-store" });
    } finally {
      clearTimeout(timer);
    }
    if (!response?.ok) return null;
    const body = await response.json();
    return typeof body?.version === "string" ? body.version : null;
  } catch {
    return null;
  }
}

/**
 * The next overlay for one choice the page made, or `null` for an unknown action.
 *
 * Kept pure so the rules are testable without a running host: what a click means
 * is exactly this, and `apply` only writes the result.
 */
/**
 * What a person pastes into the subscribe field: a repository URL is the most
 * likely thing to have on hand, so accept it, the `git@` form, and `owner/name`.
 * Returns `owner/name`, or `null` when the text names no repository.
 */
export function repoFromInput(value) {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/^https?:\/\//iu, "").replace(/^ssh:\/\//iu, "");
  const scp = /^(?:[^@/]+@)?github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/u.exec(text);
  if (scp) return `${scp[1]}/${scp[2]}`;
  const web = /^(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/u.exec(text);
  if (web) return `${web[1]}/${web[2]}`;
  const slug = /^([\w.-]+)\/([\w.-]+)$/u.exec(text);
  // `example.com/repo` also matches the bare slug shape; a dotted first segment
  // is a hostname, not an owner, so only GitHub links get that far.
  if (slug && !slug[1].includes(".")) return `${slug[1]}/${slug[2]}`;
  return null;
}

/**
 * The repository a key names, when the key carries one: `owner/name#issue:7…`.
 *
 * The collector prefixes every key with the repository it came from, so a fact
 * whose `repo` field went missing in a round trip can still be routed. This is
 * the safety net, not the primary source: the field is what the queue stores.
 * The parse lives in `scripts/key.mjs`, shared with the queue.
 */
export { repoOfKey, splitKey };

/**
 * The profile owns `wakeOn`; the panel has no control for it. A value left behind
 * in the preferences by an earlier delivery switch must not replace what the
 * profile says — that is how a correct `[author, reviewer]` profile ended up
 * waking on `reviewer` alone. Only when the profile is silent do we keep the
 * overlay's value, so a fresh install that just switched to `wakeup` still wakes
 * somebody instead of silently waking nobody (`no-role`).
 */
export function overlayPreferences(baseConfig = {}, prefs = {}) {
  const merged = { ...baseConfig, ...prefs };
  if (Array.isArray(baseConfig.wakeOn) && baseConfig.wakeOn.length > 0) {
    merged.wakeOn = baseConfig.wakeOn;
  }
  return merged;
}

export function preferenceNext(current = {}, action = "", value = "", options = {}) {
  const next = { ...current };
  const sessionId = options.sessionId ?? null;

  if (action === "delivery") {
    next.delivery = value;
    // `wakeup` without roles wakes nobody, which looks broken; `quiet` with roles
    // is a configuration error, so drop them together with the mode.
    if (value === "quiet") delete next.wakeOn;
    else if (!next.wakeOn?.length) next.wakeOn = ["reviewer"];
    return next;
  }
  // Cleaning is not a preference. The tier decides: item-tier notices are marked
  // read, repository-tier notices are archived by whichever session maintains that
  // repository. Both are side effects of facts we already found, so nobody should
  // have to pick a level by hand — and the two never contradict each other.
  if (action === "own" || action === "subscribe" || action === "release" || action === "unsubscribe") {
    const owning = action === "own" || action === "subscribe";
    const repo = repoFromInput(value);
    if (!repo) return null;
    if (!sessionId) return null;
    // A subscription belongs to the session that made it; the instance polls the
    // union of them (see `polledRepos`), so there is no separate list to keep.
    //
    // A takeover made on purpose (`own` from the panel) is also recorded against
    // the session's workspace, because that is the unit the user thinks in: the
    // folder they work in. The session id is not: closing the session, restarting
    // the host or opening a second conversation in the same folder all produce a
    // different id, and a record that only names the id is lost with it. The
    // automatic claim of the first session stays session-scoped — it is a
    // convenience, not a decision, and must not spread to later sessions.
    const workspace = typeof options.workspace === "string" ? options.workspace : null;
    const current_list = next.sessionRepos?.[sessionId] ?? [];
    const list =
      owning
        ? [...new Set([...current_list, repo])]
        : current_list.filter((entry) => entry !== repo);
    next.sessionRepos = { ...(next.sessionRepos ?? {}), [sessionId]: list };
    if (workspace) {
      const workspaceList = next.workspaceRepos?.[workspace] ?? [];
      const kept = owning
        ? [...new Set([...workspaceList, repo])]
        : workspaceList.filter((entry) => entry.toLowerCase() !== repo.toLowerCase());
      next.workspaceRepos = { ...(next.workspaceRepos ?? {}), [workspace]: kept };
    }
    return next;
  }
  if (action === "claim" || action === "unclaim") {
    // A claim names one item, not a repository: `owner/name#kind:number`. Taking a
    // whole repository over is `own`, a different signal — this one only says who
    // is answered about that one PR or issue when nobody works in its repository.
    const identity = String(value ?? "").trim();
    if (!/^[^\s#]+\/[^\s#]+#[a-z]+:\d+$/u.test(identity)) return null;
    if (!sessionId) return null;
    const claims = { ...(next.claims ?? {}) };
    if (action === "unclaim") delete claims[identity];
    else claims[identity] = sessionId;
    next.claims = claims;
    return next;
  }
  if (action === "idle") {
    // How long a session must be quiet before a wakeup may open a turn. Minutes
    // in the page, milliseconds here; zero means "as soon as nobody is busy".
    const minutes = Number(value);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 24 * 60) return null;
    next.wakeAfterIdleMs = Math.round(minutes * 60_000);
    return next;
  }
  if (action === "budget") {
    // How many wakeups an hour this instance may spend in total.
    const perHour = Number(value);
    if (!Number.isInteger(perHour) || perHour < 1 || perHour > 24) return null;
    next.wakesPerHour = perHour;
    return next;
  }
  if (action === "autonomy") {
    // How this session treats the facts it receives: `act` handles them at once
    // (the default); `confirm` finishes the current task first, then reports the
    // collected facts together and waits for the user. A per-session choice,
    // like the takeovers: one workspace can hold an automatic maintainer next
    // to a hand-driven one. Neither mode changes delivery or whether a turn opens.
    if (!["act", "confirm"].includes(value)) return null;
    if (!sessionId) return null;
    if (value === "act") {
      // The default needs no record: an empty map and a missing map read the same.
      const { [sessionId]: dropped, ...rest } = next.autonomy ?? {};
      if (Object.keys(rest).length === 0) delete next.autonomy;
      else next.autonomy = rest;
      return next;
    }
    next.autonomy = { ...(next.autonomy ?? {}), [sessionId]: value };
    return next;
  }
  return null;
}

/**
 * What the notice tells the agent to run once an event is handled.
 *
 * It names this plugin's own CLI with its absolute path, because a bare `ack`
 * resolves to nothing on a fresh install — the notice must be runnable as-is.
 */
export const DEFAULT_ACK_HINT = `node "${CLI}" ack --done -- <key>`;

/** How long to stop trying to mark threads read after the token refused. */
const MARK_READ_RECHECK_MS = 30 * 60 * 1000;
/** How long a setup probe is trusted: three short `gh` calls, not per status read. */
const SETUP_TTL_MS = 10 * 60 * 1000;
/** How long a session workspace's `owner/name` is trusted before re-reading git. */
const REPO_TTL_MS = 10 * 60 * 1000;

/** The path the client view reads; same origin as the page, so no CORS and no second port. */
const UI_ROUTE = "/inbox-bridge/status.json";
/** Where the page reports what it sees (clipping, missing layers) into the log. */
const CLIENT_LOG_ROUTE = "/inbox-bridge/client-log";
/** Where the page changes how this instance behaves; GET with a token, since routes answer GET only. */
const PREFS_ROUTE = "/inbox-bridge/prefs";
// The queue (`state.json`), the page's choices (`prefs.json`) and the event
// details (`labels.json`) all live under the state root chosen in `apply`, so
// there is one answer to "where does this instance keep its state" — see
// scripts/state-root.mjs.
/** How many event details to keep for the view. */
const RECENT_LIMIT = 60;

/** Reads a JSON file, or `null` when it is missing or unreadable. */
function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Makes sure `dir` exists, asking the file system for it only when it does not.
 *
 * `mkdirSync(dir, { recursive: true })` on a directory that already exists is
 * normally a no-op, but it still asks Windows to create it — and Windows says
 * `EPERM: operation not permitted` when the create is refused rather than the
 * path being absent. Two ordinary situations refuse it while the directory is
 * perfectly usable: a sandbox or antivirus re-applying its rules mid-boot, and
 * another process holding the directory open. Checking first means the panel
 * keeps working through both instead of reporting a bare `EPERM` about a
 * directory the user can see in Explorer.
 */
export function ensureDir(dir) {
  if (existsSync(dir)) return;
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    // Lost a race with another writer, or the create was refused but the
    // directory was there all along: only a still-missing path is a failure.
    if (!existsSync(dir)) throw writeFailure(error, dir);
  }
}

/**
 * Ask GitHub for the one scope that makes read-marking work, from the panel.
 *
 * `gh auth refresh -h github.com -s notifications --clipboard` prints a one-time
 * code and waits for a person to approve it in their own browser — the
 * approval is the part nobody can do for them, and everything else (the flow,
 * the code, the retry) is the plugin's job. Without a terminal it still runs:
 * the code arrives on stderr and the plugin hands it to the page.
 *
 * `spawn` is injectable so the tests can drive a fake child.
 */
export const DEVICE_URL = "https://github.com/login/device";

export function startScopeFix({
  cwd = process.cwd(),
  env = process.env,
  start = spawn,
  host = "github.com",
  scopes = "notifications",
  codeWaitMs = 12_000,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    // The wait for the code must hold the event loop: an unref'd timer lets a
    // host with nothing else pending exit while this promise is still open, and
    // a caller then waits forever for an answer nobody can produce.
    let timer = null;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(answer);
    };
    let child = null;
    try {
      child = start("gh", ["auth", "refresh", "-h", host, "-s", scopes, "--clipboard"], {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ ok: false, code: null, url: null, reason: String(error?.message ?? error) });
      return;
    }
    const read = (chunk) => {
      buffer += String(chunk);
      const match = /One-time code \(([A-Za-z0-9-]{4,})\)/u.exec(buffer);
      if (match) finish({ ok: true, code: match[1].toUpperCase(), url: DEVICE_URL, reason: null, child });
    };
    child?.stdout?.on?.("data", read);
    child?.stderr?.on?.("data", read);
    child?.once?.("error", (error) => {
      finish({ ok: false, code: null, url: null, reason: String(error?.message ?? error) });
    });
    child?.once?.("exit", (code) => {
      // An exit before a code is a refusal worth showing: gh says why on stderr.
      finish({
        ok: false,
        code: null,
        url: null,
        reason: buffer.trim() || `gh auth refresh exited with ${code}`,
      });
    });
    // The device code arrives in well under a second; answer within a bound either
    // way so the button always gets something to say.
    timer = setTimeout(() => {
      const match = /One-time code \(([A-Za-z0-9-]{4,})\)/u.exec(buffer);
      if (match) {
        finish({ ok: true, code: match[1].toUpperCase(), url: DEVICE_URL, reason: null, child });
        return;
      }
      // Without a code there is nothing the person could approve in the
      // browser. Stop the process so it does not sit in the background and
      // leave the page showing a permanently "asked" button.
      try {
        child?.kill?.();
      } catch {
        // The process may have ended on its own while the timer was firing.
      }
      finish({ ok: false, code: null, url: null, reason: "gh did not print a one-time code" });
    }, codeWaitMs);
  });
}

/**
 * Keep one device flow at a time, and keep its last answer where the page can
 * read it again.
 *
 * `gh auth refresh` is interactive: it prints a one-time code, then waits for
 * the person to approve it in a browser. The page that asked can disappear in
 * the meantime — the panel closes when focus moves — and a second click while
 * that process is still waiting must not start a rival flow that prints a
 * second code and leaves the first one orphaned. This owns the single process,
 * the last answer, and the `pending` flag the page needs to restore itself.
 */
export function createScopeFixer({
  start = startScopeFix,
  now = Date.now,
  onExit = () => {},
  log = () => {},
} = {}) {
  let state = { at: 0, ok: null, code: null, url: null, reason: null, pending: false };
  let child = null;
  let task = null;

  const finish = (code) => {
    child = null;
    state = {
      ...state,
      pending: false,
      ok: code === 0,
      reason: code === 0 ? null : state.reason,
    };
    if (code === 0) log("the notifications scope was granted");
    else log(`the device flow ended without the scope (exit ${code})`);
    try {
      onExit(code);
    } catch {
      // A caller's follow-up (re-probing `gh`, for example) never breaks the
      // flow that produced it.
    }
  };

  const watch = (proc) => {
    child = proc;
    // `exit` may have fired between `start()` resolving and this listener
    // attaching; Node records the code on the child, so settle from that rather
    // than waiting for an event that is already gone.
    if (proc.exitCode !== undefined && proc.exitCode !== null) {
      finish(proc.exitCode);
      return;
    }
    proc.once?.("exit", (code) => {
      if (child === proc) finish(code);
    });
  };

  const request = async ({ cwd, env } = {}) => {
    // A click while the code is still being asked for joins the request in
    // flight; a click after the code arrives but before approval reuses the
    // process. Either way `gh` is started once.
    if (task) {
      await task;
      return { ...state };
    }
    if (child && child.exitCode == null) return { ...state };
    task = (async () => {
      try {
        const answer = await start({ cwd, env });
        state = {
          at: now(),
          ok: answer.ok,
          code: answer.code,
          url: answer.url,
          reason: answer.reason,
          pending: Boolean(answer.child),
        };
        if (answer.ok) log(`asked GitHub for the notifications scope: one-time code ${answer.code}`);
        else log(`could not ask for the notifications scope: ${answer.reason}`);
        if (answer.child) watch(answer.child);
      } catch (error) {
        state = {
          at: now(),
          ok: false,
          code: null,
          url: null,
          reason: String(error?.message ?? error),
          pending: false,
        };
        log(`could not ask for the notifications scope: ${state.reason}`);
      }
    })();
    try {
      await task;
    } finally {
      task = null;
    }
    return { ...state };
  };

  return {
    request,
    state: () => ({ ...state }),
  };
}

/**
 * What a first run is missing, in the order it has to be fixed.
 *
 * Facts only — which step is done, and the command that does it. The words
 * belong to the page (zh/en), because a checklist is read once by someone who
 * has never seen this plugin and then never again.
 *
 * A row that is fine is still listed: "gh ok, logged in as X, two repositories"
 * is how an installer confirms the thing works without opening a log.
 */
export function setupChecklist({
  gh = null,
  login = null,
  scopes = null,
  repos = [],
  storage = { ok: true },
  identity = "user",
  // Nothing has been asked yet: an empty list is honest, "no gh" would be a
  // claim about a machine that was never probed.
  probed = true,
} = {}) {
  if (!probed) return [];
  const list = Array.isArray(repos) ? repos : [];
  const items = [{ id: "gh", ok: Boolean(gh), detail: gh }];
  // Without `gh` there is nothing to log into: a login row would be advice for a
  // step that cannot be taken yet.
  if (gh && identity !== "app") {
    items.push({ id: "login", ok: Boolean(login), detail: login, command: login ? null : "gh auth login" });
    if (login) {
      // Unknown scopes are not a problem to report: a fine-grained token may not
      // print the header at all, and nagging about something unverified is how
      // a checklist gets ignored.
      const known = Array.isArray(scopes);
      items.push({
        id: "scope",
        ok: !known || scopes.includes("notifications"),
        detail: known ? scopes.join(", ") : null,
        command: known && !scopes.includes("notifications") ? "gh auth refresh -h github.com -s notifications" : null,
      });
    }
  }
  items.push({
    id: "repository",
    ok: list.length > 0,
    detail: list.length > 0 ? list.join(", ") : null,
    command: list.length > 0 ? null : null,
  });
  if (storage && storage.ok === false) {
    items.push({ id: "storage", ok: false, detail: storage.root ?? null, command: null });
  }
  return items;
}

/**
 * Ask the machine's `gh` what it is: which version, who is logged in, and what
 * the token may do. Cheap enough to run once per ten minutes and never on the
 * path a poll takes, and every probe is injectable so the tests stay offline.
 */
export function probeSetup({ cwd = process.cwd(), env = process.env, run = null } = {}) {
  const call =
    run ??
    ((argv) =>
      execFileSync("gh", argv, {
        cwd,
        env,
        encoding: "utf8",
        timeout: 8_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }));
  const facts = { gh: null, login: null, scopes: null };
  try {
    facts.gh = String(call(["--version"])).trim().split(/\r?\n/u)[0] || "gh";
  } catch {
    // No gh on PATH: the first row of the checklist, and nothing else applies.
    return facts;
  }
  try {
    facts.login = String(call(["api", "user", "--jq", ".login"])).trim() || null;
  } catch {
    // Present but not logged in; the row says which command fixes it.
    return facts;
  }
  try {
    facts.scopes = parseOauthScopes(call(["api", "--include", "user"]));
  } catch {
    facts.scopes = null;
  }
  return facts;
}

/**
 * What the preferences become when a session closes, or `null` when nothing
 * changes.
 *
 * Closing a conversation must stop the instance polling a repository nobody owns
 * any more — but only for a subscription that belonged to that session alone. A
 * takeover the user made on purpose is also recorded against the workspace, so
 * that record keeps it: the host disposes every agent context when it shuts down,
 * and dropping the list there would empty the panel on each restart with no way
 * to recover the original.
 */
export function subscriptionAfterClose(prefs = {}, sessionId = null, workspace = null) {
  if (!sessionId || !prefs.sessionRepos?.[sessionId]) return null;
  const owned = new Set(
    (workspace && Array.isArray(prefs.workspaceRepos?.[workspace])
      ? prefs.workspaceRepos[workspace]
      : []
    ).map((entry) => String(entry).toLowerCase()),
  );
  const kept = (prefs.sessionRepos[sessionId] ?? []).filter((entry) =>
    owned.has(String(entry).toLowerCase()),
  );
  const sessionRepos = { ...prefs.sessionRepos };
  if (kept.length > 0) sessionRepos[sessionId] = kept;
  else delete sessionRepos[sessionId];
  return { ...prefs, sessionRepos };
}

/**
 * `owner/name` candidates that this machine's live sessions point at, newest
 * workspace first, with whether anything already takes them over.
 *
 * Detection is a reading of what is already true — the folders DSH has open — not
 * a guess about what the user wants. The panel offers the list; taking one is the
 * same `own` action as typing it by hand.
 */
export function detectCandidates(agents = [], options = {}, cache = new Map(), now = Date.now()) {
  const seen = new Map();
  const owned = new Set((options?.owned ?? []).map((entry) => String(entry).toLowerCase()));
  for (const agent of agents) {
    const cwd = agent?.session?.header?.cwd ?? options?.cwd ?? null;
    const repo = repoOf(agent, options, cache, now);
    if (!repo || !cwd) continue;
    const key = repo.toLowerCase();
    if (seen.has(key)) continue;
    seen.set(key, { repo, cwd, owned: owned.has(key) });
  }
  return [...seen.values()];
}

/**
 * The `pnpm` and `node` that belong to the running client, or `null` for each
 * when this is not the desktop app. A profile's `node_modules` is laid out by
 * whichever package manager built it, and a different one refuses the store with
 * `ERR_PNPM_UNEXPECTED_STORE` — so an update runs through the client's own copy,
 * never through whatever happens to be on PATH.
 *
 * `process.resourcesPath` is where Electron puts the app payload; the layout
 * under it is `runtime/primary-runtime/dependencies/{pnpm,node}`. The fallbacks
 * only matter for a plain node process that runs the same bundle in a checkout.
 */
export function runtimeBinaries({
  resourcesPath = process.resourcesPath ?? null,
  execPath = process.execPath,
  exists = existsSync,
  platform = process.platform,
} = {}) {
  const nodeRel = join("runtime", "primary-runtime", "dependencies", "node", "bin", platform === "win32" ? "node.exe" : "node");
  const pnpmRel = join("runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.cjs");
  const roots = [
    ...(resourcesPath ? [resourcesPath] : []),
    join(dirname(execPath), "resources"),
    join(dirname(execPath), "..", "resources"),
    join(dirname(execPath), "..", "..", "resources"),
  ];
  const found = { node: null, pnpmCli: null };
  for (const root of roots) {
    if (!found.node && exists(join(root, nodeRel))) found.node = join(root, nodeRel);
    if (!found.pnpmCli && exists(join(root, pnpmRel))) found.pnpmCli = join(root, pnpmRel);
  }
  return found;
}

/**
 * The command that installs one version of this plugin into a profile.
 *
 * `--config.minimum-release-age=0` is not a convenience: pnpm's release-age policy
 * refuses a version published less than a day ago, which is exactly the version the
 * user just clicked. Without a client pnpm the fallback is `npm install`, which
 * keeps the profile consistent with the lockfile it wrote — a mismatch between the
 * two package managers is what `ERR_PNPM_UNEXPECTED_STORE` reports.
 */
export function updateSpec(version, binaries = runtimeBinaries()) {
  if (binaries?.pnpmCli) {
    return {
      manager: "pnpm",
      spec: {
        command: binaries.node ?? process.execPath,
        args: [binaries.pnpmCli, "add", `dsh-inbox-bridge@${version}`, "--config.minimum-release-age=0"],
      },
    };
  }
  return {
    manager: "npm",
    spec: {
      command: "npm",
      args: ["install", `dsh-inbox-bridge@${version}`, "--no-audit", "--no-fund"],
    },
  };
}

/**
 * Which profile this copy of the plugin was installed into.
 *
 * The page that offers the button runs inside one profile, and that profile is
 * the only place the update may touch: `~/.dsh/profiles/<name>` whose
 * `node_modules/dsh-inbox-bridge` resolves to this package. An installation
 * through `link:` (a development checkout) is still found by the dependency
 * entry, because its `node_modules` path is a junction to the same directory.
 */
export function profileDirFor({
  home = join(homedir(), ".dsh"),
  selfDir = dirname(fileURLToPath(import.meta.url)),
  readJson = (file) => JSON.parse(readFileSync(file, "utf8")),
  exists = existsSync,
  names = null,
} = {}) {
  const root = join(home, "profiles");
  let candidates = Array.isArray(names) ? names : [];
  if (!Array.isArray(names)) {
    try {
      candidates = readdirSync(root).filter((name) => exists(join(root, name, "package.json")));
    } catch {
      candidates = [];
    }
  }
  const matches = [];
  for (const name of candidates) {
    const dir = join(root, name);
    let manifest = null;
    try {
      manifest = readJson(join(dir, "package.json"));
    } catch {
      manifest = null;
    }
    if (!manifest?.dependencies?.["dsh-inbox-bridge"]) continue;
    const installed = join(dir, "node_modules", "dsh-inbox-bridge");
    matches.push({ dir, installed: exists(installed) ? realpathSync(installed) : null });
  }
  const self = (() => {
    try {
      return realpathSync(selfDir);
    } catch {
      return selfDir;
    }
  })();
  const exact = matches.find((match) => match.installed && match.installed === self);
  return (exact ?? matches[0])?.dir ?? null;
}

/**
 * What to say about threads the poll could not mark read, or `null` when every
 * thread was cleared.
 *
 * A token without the `notifications` scope answers `404 … This API operation
 * needs the "notifications" scope`, which reads like a broken plugin. The
 * sentence that matters is the fix, so it is the sentence that gets logged and
 * carried to the page — once per distinct reason, not once per thread.
 */
export function markReadVerdict(failures = []) {
  const list = (Array.isArray(failures) ? failures : []).filter(Boolean);
  if (list.length === 0) return null;
  const scopeMissing = list.some((entry) => /notifications/iu.test(String(entry?.reason ?? "")));
  const reason = scopeMissing
    ? "the gh token has no `notifications` scope"
    : String(list[0]?.reason ?? "unknown");
  return {
    count: list.length,
    reason,
    scopeMissing,
    log: scopeMissing
      ? `could not mark ${list.length} thread(s) read: ${reason} — one fix: gh auth refresh -h github.com -s notifications`
      : `could not mark ${list.length} thread(s) read: ${reason}`,
    hint: scopeMissing ? "gh auth refresh -h github.com -s notifications" : null,
  };
}

/**
 * Names the path a write could not reach, because the raw message leaves the
 * user with `EPERM` and no idea which of their own directories is involved.
 */
export function writeFailure(error, target) {
  const detail = error instanceof Error ? error.message : String(error);
  const code = error?.code ? `${error.code}: ` : "";
  const named = new Error(`could not write ${target} — ${code}${detail.replace(/^[A-Z]+: /, "")}`);
  named.code = error?.code ?? "EWRITE";
  named.target = target;
  named.cause = error;
  return named;
}

const DEFAULTS = Object.freeze({
  // One name everywhere: the pill, the panel title and the market entry all say
  // "GitHub 收件箱". The panel used to be titled differently from the pill it
  // opened from, which reads as two different things.
  label: "GitHub 收件箱",
  cwd: process.cwd(),
  repo: null,
  /** Watch several repositories from one instance: `["owner/one", "owner/two"]`. */
  repos: [],
  /**
   * How often to poll *while a turn is running*. There is no idle polling: a
   * turn start polls once, a long turn re-polls on this interval, and the turn
   * end polls once (see `apply`). Idle sessions cost nothing.
   */
  intervalMs: 60 * 1000,
  /**
   * How long one poll may take. A poll of two repositories costs ~30 s of
   * sequential `gh` calls, so the old 45 s ceiling killed a real cycle every
   * forty minutes and logged it as a failed command — see `runCommand`.
   */
  timeoutMs: 120_000,
  maxEvents: 6,
  /** command the notice tells the agent to run; set it to your project's wrapper */
  ackHint: DEFAULT_ACK_HINT,
  /** delivered-but-unhandled events come back after this long */
  resurfaceMs: 6 * 60 * 60 * 1000,
  /** one reminder at most this often when the workspace has no repo */
  offlineReminderMs: 12 * 60 * 60 * 1000,
  /**
   * `quiet` only queues the notice for an agent's next turn; `wakeup` also opens
   * one turn, but only for the roles in `wakeOn` and only after an idle gap (see
   * `wakeAfterIdleMs`). Mirrors tool-jobs' `completionDelivery`.
   */
  delivery: "quiet",
  /** log every boundary event (turn start/end, message, registration) — for wiring problems */
  debug: false,
  /**
   * Roles allowed to open a turn on an idle session. Empty by default: a notice
   * may queue silently for hours, but it never spends the user's attention
   * unasked. `["reviewer"]` is the usual first choice — a review asked of you is
   * the one thing that genuinely blocks someone else.
   */
  wakeOn: [],
  /** How long a session must have been quiet before a wakeup is allowed. */
  wakeAfterIdleMs: 15 * 60 * 1000,
  /** Wakeups allowed in a rolling hour, across every session. 0 disables wakeups. */
  wakesPerHour: 2,
  /** wakeups one agent may take before its next human message, then it only queues */
  maxConsecutiveWakes: 3,
  /**
   * Which GitHub identity the poller reads as. `kind: "user"` uses the ambient
   * `gh` login; `kind: "app"` needs a token (`token` or `tokenEnv`) and has no
   * notification stream — the poller then reads repository feeds only.
   */
  identity: { kind: "user", login: null, token: null, tokenEnv: null },
  /** Event roles this host accepts (`author`/`reviewer`/`assignee`/`mention`/`incoming`/`ci`); empty = all */
  roles: [],
  /**
   * Which notification threads to mark read once a poll has read them: `"repo"`
   * only the watched repositories, `"all"` everything the feed returns, `"off"`
   * leaves the inbox alone. GitHub has no "done" API, so this is read, not done.
   */
  clear: "repo",
  poll: { command: process.execPath, args: [CLI, "poll"] },
  ack: { command: process.execPath, args: [CLI, "ack"] },
});

/**
 * The one stable handle on a session-backed agent.
 *
 * `agent/status` and `session/event` each hand out objects that are equal by
 * session but not necessarily the same reference the registry holds, so every
 * lookup goes through this key instead of object identity.
 */
export function keyOf(agent) {
  return agent?.session?.id ?? agent?.id ?? null;
}

export function apply(ctx, config) {
  const baseConfig = config ?? {};
  const options = mergeConfig(baseConfig);
  // State belongs to the plugin, not to whatever project directory the session
  // happens to sit in: a read-only, synced or another-account workspace turned
  // "take this repository" into `EPERM … mkdir`, and there was nothing an
  // installer could do about it from inside the plugin. See scripts/state-root.mjs
  // for the order of candidates and why each one is tried.
  const state = stateRootFor({ cwd: options.cwd, env: process.env });
  // Children (the poller, the ack CLI) write under the same root, and they cannot
  // read this object: the environment is how they learn it.
  options.stateRoot = state.root;
  const stateDir = state.queueDir;
  const logPath = join(stateDir, "plugin.log");
  /**
   * What the page is allowed to change, and how. Routes in this host answer GET
   * and HEAD only, so a choice arrives as query parameters; the token keeps a
   * random web page from changing this instance behind the user's back.
   */
  const prefsFile = join(stateDir, "prefs.json");
  const uiToken = randomUUID();
  // A preferences file that cannot be read as JSON is a real situation — a manual
  // edit, a truncated write, a synced folder half updated. Starting empty is right
  // (the instance still works), but it must not overwrite the file: the takeovers
  // in it are the user's decision, and the next `persistPrefs` would replace them
  // with the empty object. Park a copy and say so.
  const rawPrefs = existsSync(prefsFile) ? readFileSync(prefsFile, "utf8") : null;
  let prefs = {};
  let prefsUnreadable = null;
  if (rawPrefs !== null) {
    try {
      prefs = JSON.parse(rawPrefs);
    } catch (error) {
      prefsUnreadable = `${prefsFile} is not valid JSON (${error.message})`;
      const aside = `${prefsFile}.broken-${new Date().toISOString().replace(/[:.]/gu, "-")}`;
      try {
        writeFileSync(aside, rawPrefs);
        prefsUnreadable = `${prefsUnreadable}; a copy is at ${aside}`;
      } catch {
        // Nothing more to try: the file is unreadable and so is its directory.
      }
    }
    if (prefs && typeof prefs !== "object" || Array.isArray(prefs)) {
      prefsUnreadable = `${prefsFile} does not hold a JSON object`;
      prefs = {};
    }
  }
  const persistPrefs = (next) => {
    ensureDir(dirname(prefsFile));
    try {
      writeFileSync(prefsFile, `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      throw writeFailure(error, prefsFile);
    }
  };
  const applyPrefs = (next) => {
    const merged = mergeConfig(overlayPreferences(baseConfig, next));
    // Persist first: a choice the instance cannot write down is a choice it
    // must not start honouring, or the panel shows a setting that is gone on
    // the next reload.
    persistPrefs(next);
    prefs = next;
    Object.assign(options, merged);
    return merged;
  };
  /**
   * What one session watches: exactly what it subscribed to, nothing inherited.
   * The first session in a workspace takes its repository as a default (recorded
   * in `prefs.sessionRepos` by `claimSubscription`); every later session starts
   * with nothing and takes a repository from the page. Subscribing is the same
   * act as "this session is concerned with this repository", which is why there
   * is no second setting for it.
   */
  const sessionReposOf = (sessionId) => {
    const explicit = sessionId ? prefs.sessionRepos?.[sessionId] : null;
    return Array.isArray(explicit) ? explicit : [];
  };
  if (Object.keys(prefs).length > 0) {
    try {
      Object.assign(options, mergeConfig(overlayPreferences(baseConfig, prefs)));
    } catch (error) {
      // An overlay that cannot be merged must not stop the instance, but it also
      // must not vanish without a word: whatever it asked for is not happening.
      log(`overlay ignored: ${error.message ?? error}`);
      prefs = {};
    }
  }
  // The published version this copy should tell the user about. Filled by a
  // background check; a failed/offline check simply leaves it unknown. Never
  // applied automatically — upgrading a running plugin is an agent/user action.
  let updateInfo = null;
  /**
   * The last in-place update this instance started: which version, through which
   * package manager, and how it ended. The page shows it instead of a bare notice,
   * because "a newer version exists" without the step that installs it is exactly
   * the kind of notice that gets ignored.
   *
   * The update never restarts the host: replacing the files of a running plugin
   * does not change the code already loaded, and restarting an application from
   * inside itself is the user's decision, not an install step.
   */
  let updateJob = { state: "idle", version: null, at: 0, manager: null, detail: null };
  const startUpdate = (version) => {
    if (updateJob.state === "running") return updateJob;
    if (!/^\d+\.\d+\.\d+$/u.test(String(version ?? ""))) {
      updateJob = { state: "failed", version: null, at: Date.now(), manager: null, detail: "not a version" };
      return updateJob;
    }
    const dir = profileDirFor();
    if (!dir) {
      updateJob = {
        state: "failed",
        version,
        at: Date.now(),
        manager: null,
        detail: "no profile lists this plugin",
      };
      return updateJob;
    }
    const { manager, spec } = updateSpec(version);
    updateJob = { state: "running", version, at: Date.now(), manager, detail: dir };
    let buffer = "";
    const note = (chunk) => {
      buffer = `${buffer}${chunk}`.slice(-2_000);
    };
    let child = null;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: dir,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      updateJob = {
        state: "failed",
        version,
        at: Date.now(),
        manager,
        detail: describe(error),
      };
      log(`could not start the update to ${version}: ${updateJob.detail}`);
      return updateJob;
    }
    child.stdout?.on("data", (chunk) => note(chunk));
    child.stderr?.on("data", (chunk) => note(chunk));
    child.once("error", (error) => {
      updateJob = { state: "failed", version, at: Date.now(), manager, detail: describe(error) };
      log(`the update to ${version} could not run: ${updateJob.detail}`);
    });
    child.once("exit", (code) => {
      const last = buffer.trim().split(/\r?\n/u).filter(Boolean).pop() ?? "";
      updateJob =
        code === 0
          ? {
              state: "done",
              version,
              at: Date.now(),
              manager,
              detail: `installed ${version}; restart DSH to load it`,
            }
          : { state: "failed", version, at: Date.now(), manager, detail: last || `exit ${code}` };
      log(
        code === 0
          ? `installed ${version} with ${manager}; restart DSH to load it`
          : `the update to ${version} failed (exit ${code}): ${updateJob.detail}`,
      );
    });
    log(`updating to ${version} with ${manager} in ${dir}`);
    return updateJob;
  };
  const agents = new Map();
  /** One re-poll timer per session that is currently running a turn. */
  const turnTimers = new Map();
  let polling = false;
  // Keys injected in this process; used when the ack command fails so a broken
  // ack cannot turn into an every-interval notification loop.
  const recentlyDelivered = new Map();
  /** Per-agent `owner/name` of its session workspace, refreshed on a TTL. */
  const repoNames = new Map();
  /** Per-agent branch that workspace has checked out, same window as `repoNames`. */
  const branches = new Map();
  /** Wakeups taken since each agent's last human message, for `maxConsecutiveWakes`. */
  const wakeStreak = new Map();
  /** When each session last did anything; a wakeup needs `wakeAfterIdleMs` of quiet. */
  const lastActive = new Map();
  /** Wakeup timestamps inside the last hour, for `wakesPerHour`. */
  const wakes = [];
  let lastOfflineNoticeAt = 0;
  /** Said once per process, so "nothing is subscribed" is visible but not noisy. */
  let warnedNoSubscription = false;

  // Check for a newer published version in the background. It reports only; the
  // first check runs shortly after boot, then every six hours. A check that fails
  // (offline, blocked registry) leaves `updateInfo` null and says nothing.
  const refreshUpdate = async () => {
    const latest = await checkLatestVersion();
    const notice = updateNotice(SELF_VERSION, latest);
    if (notice && (!updateInfo || updateInfo.latest !== notice.latest)) {
      log(`a newer dsh-inbox-bridge is published: ${latest} (this copy ${SELF_VERSION}); reporting it in the panel`);
    }
    updateInfo = notice;
  };
  const updateTimer = setTimeout(() => {
    void refreshUpdate();
    const timer = setInterval(() => void refreshUpdate(), UPDATE_CHECK_MS);
    timer.unref?.();
    ctx.effect(() => () => clearInterval(timer));
  }, 5_000);
  updateTimer.unref?.();
  ctx.effect(() => () => clearTimeout(updateTimer));

  /**
   * Everything worth reading: the repositories the live sessions subscribe to,
   * plus any the profile names explicitly. Nobody watching a repository means
   * nobody wants its events, so the poller stops reading it — polling a
   * repository no session is concerned with only produces work for the ignore
   * pile and makes "the plugin keeps running" false in the way that matters.
   */
  const polledRepos = () => {
    const union = new Set();
    for (const entry of options.repos ?? []) union.add(String(entry));
    for (const [id, list] of Object.entries(prefs.sessionRepos ?? {})) {
      if (!agents.has(id)) continue;
      for (const entry of list ?? []) union.add(String(entry));
    }
    return [...union];
  };

  const log = (line) => {
    try {
      ensureDir(dirname(logPath));
      appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Logging must never break polling.
    }
  };

  /** Wiring trace, off unless `debug: true`: every boundary event the plugin sees. */
  const debug = (line) => {
    if (options.debug) log(`debug: ${line}`);
  };

  // The queue file records only status and time, so the view would show bare
  // keys. Keep the details this process saw next to the queue, so a reload of
  // the Host does not turn every row back into `run:43951300067`.
  const labelsFile = join(stateDir, "labels.json");
  const recent = new Map();
  for (const [key, label] of Object.entries(readJsonSync(labelsFile) ?? {})) {
    if (label && typeof label === "object") recent.set(key, label);
  }
  const rememberEvents = (events) => {
    for (const event of events) {
      recent.delete(event.key);
      recent.set(event.key, {
        kind: event.label ?? event.kind ?? null,
        role: event.role ?? null,
        title: event.title ?? null,
        url: event.url ?? null,
      });
    }
    while (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value);
    try {
      ensureDir(dirname(labelsFile));
      writeFileSync(labelsFile, `${JSON.stringify(Object.fromEntries(recent), null, 0)}\n`);
    } catch {
      // The view is a convenience; never let it break a poll.
    }
  };

  const readJson = (file) => readJsonSync(file);

  /**
   * Everything the page needs in one read: what this instance watches, as whom,
   * how it delivers, and the queue as it stands. Statuses come from the queue
   * file (the CLI's record of truth); details come from `recent`.
   */
  /**
   * Whether threads can be marked read at all. A token without the
   * `notifications` scope answers every PATCH with the same 404, so the poll
   * stops trying for a while and says the reason once — a fresh install with a
   * plain `gh auth login` has no such scope, and one line with the fix is worth
   * more than one 404 per thread per minute.
   */
  const markRead = { blocked: false, reason: null, at: 0 };
  /**
   * What the machine is missing, asked of `gh` rather than guessed from a
   * failure. Probed on the poll's own clock (never on a status read: the page
   * polls status often, and three subprocesses per read is a tax on every
   * session), and re-probed when the answer could have changed.
   */
  let setupFacts = { gh: null, login: null, scopes: null, at: 0, probed: false };
  const refreshSetup = () => {
    setupFacts = { ...probeSetup({ cwd: options.cwd }), at: Date.now(), probed: true };
  };
  /**
   * The last attempt at the device flow, kept only to be shown: the code, where
   * to type it, and — after the approval lands — that it worked. It also owns
   * the process, so a panel that closed and reopened can ask again without
   * starting a second `gh auth refresh` beside the first.
   */
  const scopeFixer = createScopeFixer({
    log,
    onExit: (code) => {
      if (code !== 0) return;
      // Ask again right now: the row should turn green without waiting for the
      // next probe window.
      try {
        refreshSetup();
      } catch {
        // A probe never breaks the host.
      }
    },
  });

  const uiPayload = (sessionId = null) => {
    const agent = sessionId ? agents.get(sessionId) : null;
    const scopeFix = scopeFixer.state();
    // What this session watches: only what it took over. The instance polls the
    // union of those takeovers.
    const watched = sessionId ? sessionReposOf(sessionId) : [];
    // A workspace without a remote is still a workspace: if the session took over
    // exactly one repository, that is the one it works in.
    const repo = (agent ? repoOf(agent) : null) ?? (watched.length === 1 ? watched[0] : null);
    const session = agent
      ? {
          id: sessionId,
          repo,
          repos: watched,
          roles: options.roles ?? [],
          // The choice is per session, like the takeovers: one workspace can
          // hold an automatic maintainer next to hand-driven sessions.
          autonomy: prefs.autonomy?.[sessionId] ?? "act",
        }
      : null;
    const base = buildUiPayload({
      options,
      queue: readJson(join(stateDir, "state.json"))?.events,
      source: readJson(join(state.sourceDir, "state.json")),
      recent,
      session,
      polled: polledRepos(),
    });
    // Where the routing rules reach nobody, the panel offers a claim; where a
    // session already spoke for an item, the panel says who. Same computation as
    // `audienceFor`, done once here so the page does not have to guess.
    const workingRepos = new Set();
    const ownedRepos = new Set();
    for (const [id, agent] of agents) {
      const found = repoOf(agent);
      if (found) workingRepos.add(String(found).toLowerCase());
      for (const entry of sessionReposOf(id)) ownedRepos.add(String(entry).toLowerCase());
    }
    const claims = prefs.claims ?? {};
    const events = (base.events ?? []).map((event) => {
      const identity = itemIdentity(event.key);
      const named = /^[^\s#]+\/[^\s#]+#[a-z]+:\d+$/u.test(identity);
      const repo = String(event.repo ?? "").toLowerCase();
      const claimedBy = named ? claims[identity] ?? null : null;
      return {
        ...event,
        claim: named ? identity : null,
        claimedBy,
        // Offered only where a claim would actually change the answer: a session
        // that works in the repository or took it over is already answered.
        claimable: named && eventTier(event) === "item" && !claimedBy && !workingRepos.has(repo) && !ownedRepos.has(repo),
      };
    });
    return {
      ...base,
      events,
      // The page proves it is this process's page before it may change anything,
      // and shows which choices came from it rather than from the profile. The
      // token rides in this response only because the route that answers it
      // already refused every caller that is not the host's own page.
      token: uiToken,
      overlay: Object.keys(prefs),
      sessionId,
      update: updateInfo,
        // What the last "update" click did, so the button can say "installed,
        // restart to load it" instead of going quiet after the install finishes.
        updateJob,
        // Present only when the preferences file survived but its contents did
        // not parse; the page shows it once so the user knows why their rows are
        // back to the defaults.
        prefsUnreadable,
      // Where state goes, and — when no root could be written — why. The page
      // shows this only when it is not fine: a plugin that cannot remember a
      // setting has to say so instead of quietly forgetting it.
      storage: { root: state.root, from: state.from, ok: state.ok, reason: state.reason },
      // Threads the poll could not mark read. Shown on the page because the
      // consequence is visible there — GitHub keeps showing them as unread —
      // and the fix is one command the page can print.
      markRead: markRead.blocked ? { blocked: true, reason: markRead.reason } : { blocked: false, reason: null },
      // The first screen: what a fresh install still has to do, in the order it
      // has to be done. Facts only — the words live in client.js.
      setup: setupChecklist({
        gh: setupFacts.gh,
        login: setupFacts.login,
        scopes: setupFacts.scopes,
        repos: polledRepos(),
        storage: state,
        identity: options.identity.kind,
        probed: setupFacts.probed,
      }),
      // The device-flow attempt behind the scope row: its code, whether the
      // process is still waiting for approval, and whether it landed. `null`
      // when nobody has tried.
      setupFix: scopeFix.at > 0 ? scopeFix : null,
      // What the migration copied the first time a newer root was used.
      storageMoved: state.migrated?.copied?.length ? state.migrated.copied : null,
    };
  };

  // What the plugin believes it is doing, for `dsh-inbox-bridge status`: the
  // effective config without secrets, plus where the state lives.
  const writeRuntime = () => {
    try {
      ensureDir(stateDir);
      writeFileSync(
        join(stateDir, "runtime.json"),
        `${JSON.stringify(
          {
            at: new Date().toISOString(),
            cwd: options.cwd,
            // Where this instance actually keeps its state, and how that place
            // was chosen: the first thing to look at when a machine says it
            // cannot remember anything.
            state: { root: state.root, from: state.from, ok: state.ok, reason: state.reason },
            repo: options.repo,
            repos: polledRepos(),
            intervalMs: options.intervalMs,
            delivery: options.delivery,
            clear: options.clear,
            wakeOn: options.wakeOn,
            wakeAfterIdleMs: options.wakeAfterIdleMs,
            wakesPerHour: options.wakesPerHour,
            maxConsecutiveWakes: options.maxConsecutiveWakes,
            maxEvents: options.maxEvents,
            resurfaceMs: options.resurfaceMs,
            roles: options.roles,
            autonomy: prefs.autonomy ?? {},
            identity: {
              kind: options.identity.kind,
              login: options.identity.login,
              token: options.identity.token || options.identity.tokenEnv ? "configured" : null,
            },
          },
          null,
          2,
        )}\n`,
      );
    } catch {
      // Diagnostics must never break polling.
    }
  };

  const announceOffline = (reason) => {
    const now = Date.now();
    if (now - lastOfflineNoticeAt < options.offlineReminderMs) return;
    lastOfflineNoticeAt = now;
    const text = formatOfflineNotice(options, reason);
    // Only sessions that cannot name a repository themselves get the advice:
    // telling a session that already points at a repository is pure noise.
    const targets = [...agents.values()].filter((agent) => repoOf(agent, options, repoNames) === null);
    if (targets.length === 0) return;
    for (const agent of targets) {
      try {
        agent.inject(buildMessage(0, text, options.label));
      } catch (error) {
        log(`offline inject failed: ${describe(error)}`);
      }
    }
    log(`injected offline reminder: ${reason}`);
  };

  // Reading a thread and leaving it unread is what makes an inbox unusable, so
  // the poll marks the threads it turned into facts read — through the API, in
  // the same `gh` call it already makes. There is no browser to sign into:
  // "Done" is a page action over a private endpoint, "read" is an API call, and
  // for a poller the two are the same thing: neither comes back in the feed.
  let startedAt = 0;

  const poll = async (trigger = {}) => {
    debug(`poll: enter (polling=${polling}, agents=${agents.size}, since=${Date.now() - startedAt}ms)`);
    if (!routeReady) registerStatusRoute();
    if (polling || agents.size === 0) return;
    // Nothing is subscribed to anything: there is nothing to read. Polling the
    // workspace repository instead would be a subscription nobody made — the
    // exact reason a session that never asked for GitHub traffic was being told
    // about it — so the poller stands down and says why, once.
    const repos = polledRepos();
    if (repos.length === 0) {
      if (!warnedNoSubscription) {
        warnedNoSubscription = true;
        log("no repositories owned: nothing to poll until a session takes one");
      }
      return;
    }
    // Turn start fires both a status change and a session event; one poll is
    // enough for both, and a duplicate would only spend a second `gh` call.
    if (Date.now() - startedAt < 3_000) return;
    startedAt = Date.now();
    polling = true;
    // Ask the machine what it is missing before deciding anything: a setup that
    // is not finished should say so on this poll, not on the one after the user
    // asks why nothing happens.
    if (!setupFacts.probed || Date.now() - setupFacts.at > SETUP_TTL_MS) {
      try {
        refreshSetup();
      } catch {
        // A probe never fails a poll; the checklist stays as it was.
      }
    }
    const scoped = {
      ...options,
      repos,
      repo: repos.length === 1 ? repos[0] : options.repo,
      // A turn that just ended may have been given facts it never acted on: the
      // notice landed while the model was answering something else. The poll that
      // follows the idle transition asks the queue to treat those first deliveries
      // as due again, once, so the wakeup gate below can open a turn for them
      // instead of waiting six hours.
      ...(trigger.afterIdle ? { reRaise: true } : {}),
      // While the token cannot mark threads read there is nothing to try: N
      // PATCHes per poll would each answer the same 404. Back off, and look
      // again on a slower clock — a token can gain the scope mid-run.
      ...(markRead.blocked && Date.now() - markRead.at < MARK_READ_RECHECK_MS
        ? { clear: "off" }
        : {}),
    };
    const attemptingClear = (scoped.clear ?? "repo") !== "off";
    try {
      const payload = await pollEvents(scoped);
      debug(`poll: payload skipped=${payload.skipped ?? "no"} events=${payload.events?.length ?? 0}`);
      if (payload.cleared > 0) {
        markRead.blocked = false;
        markRead.reason = null;
        log(`marked ${payload.cleared} notification(s) read`);
      }
      // One line per distinct reason, not one per thread: the reason is a
      // standing fact about the token, and repeating it every minute teaches
      // whoever reads the log to skip the line that matters.
      const verdict = markReadVerdict(payload.clearFailed);
      if (verdict && attemptingClear) {
        const repeat = markRead.reason === verdict.reason;
        markRead.blocked = true;
        markRead.reason = verdict.reason;
        markRead.at = Date.now();
        // The token's scopes are the cause: have the checklist re-ask on the
        // next poll so the row appears with the command that fixes it.
        setupFacts.at = 0;
        if (!repeat) log(verdict.log);
      }
      if (payload.skipped) {
        // A poll that cannot reach the source must leave a trace; silence here is
        // how a broken install looks exactly like an empty inbox.
        log(`poll skipped: ${payload.skipped}`);
        // No source at all: tell the user once in a while instead of failing silently.
        if ((scoped.repos?.length ?? 0) === 0) announceOffline(payload.skipped);
        return;
      }
      const now = Date.now();
      // Only facts the source just reported count as "found something": a held
      // fact comes back in `payload.events` on every poll, and sweeping for it
      // would open a browser once a minute for news nobody new has seen.
      const freshCount = (payload.events ?? []).filter((event) => !event?.carried).length;
      // A fact that lost its repository in a round trip still carries one in its
      // key. Restore it before any routing decision: without it the gates below
      // have nothing to compare and would hand the news to the wrong session.
      const { events, suppressed } = filterUndelivered(
        payload.events,
        recentlyDelivered,
        now,
        options.resurfaceMs,
      );
      for (const event of events) {
        if (event && !event.repo) {
          const fromKey = repoOfKey(event.key);
          if (fromKey) event.repo = fromKey;
        }
      }
      if (suppressed > 0) log(`suppressed ${suppressed} event(s) already delivered; waiting for ack`);
      if (events.length === 0) return;
      rememberEvents(events);
      // Each session gets the facts that belong to it, and the tier decides who that is.
      // Every session is a candidate, running or not: `inject` adds model-facing
      // context without waking the driver (dsh-agent/README.zh.md), so a turn in
      // flight reads it at its next step instead of being interrupted. Holding it
      // back for an idle moment starves exactly the sessions that work longest —
      // this one waited days with twelve facts queued and never told any of them.
      // Repository-tier facts (a red default branch, an advisory, a recovery) are the
      // maintainer's ledger: only the sessions that took the repository over see them.
      // Item-tier facts hang on one PR or issue; they go to whoever is working in that
      // repository, because that is the session whose own action is being answered —
      // and if nobody works there, to the sessions that took it over; if nobody took
      // it over either, to nobody: the fact waits in the queue and on the panel.
      const audiences = new Map();
      // Ownership is decided by the whole roster, not by who happens to be idle:
      // a fact about my repository belongs to me even while I am mid-turn, and it
      // waits for me instead of being handed to whichever other session is free.
      const roster = [...agents.values()];
      // A session that owns exactly one repository still works in it even when
      // the workspace has no remote (a worktree, a detached directory): fall back
      // to what it owns, so "whoever works in this repository" can match.
      for (const agent of roster) {
        if (repoNames.get(keyOf(agent))) continue;
        const found = repoOf(agent, options, repoNames) ?? sessionReposOf(keyOf(agent))[0] ?? null;
        if (found) repoNames.set(keyOf(agent), found);
      }
      // Which branch each session's checkout is on. Read once per window, and only
      // for sessions whose workspace is the repository being routed.
      for (const agent of roster) {
        const id = keyOf(agent);
        if (!branches.has(id)) branches.set(id, branchOf(agent, options, branches));
      }
      const audienceOf = (event) => {
        const repo = event?.repo ?? repoOfKey(event?.key) ?? scoped.repo ?? null;
        const tier = eventTier(event);
        // A claim is the one thing a session says out loud about a single item, so it
        // beats every inference about who is answered. Repository-tier facts are not
        // claimable, so a stale claim can never divert a CI failure.
        const claim = tier === "item" ? (prefs.claims ?? {})[itemIdentity(event?.key)] ?? null : null;
        // The branch a fact names: a PR carries `headRefName`, a run carries
        // `branch`. It is what separates two sessions in one repository.
        const branch = tier === "item" ? (event?.branch ?? event?.headRefName ?? null) : null;
        const cacheKey = `${tier}|${String(repo ?? "").toLowerCase()}|${claim ?? ""}|${branch ?? ""}`;
        if (!audiences.has(cacheKey)) {
          audiences.set(
            cacheKey,
            new Set(
              audienceFor(tier, repo, roster, {
                owns: (agent) => {
                  const wanted = String(repo ?? "").toLowerCase();
                  return sessionReposOf(keyOf(agent)).some((entry) => String(entry).toLowerCase() === wanted);
                },
                repoNames,
                branches,
                branch,
                claim,
              }),
            ),
          );
        }
        return audiences.get(cacheKey);
      };
      const roleAllows = (agent, event) => roleAllowed(options.roles, event);
      const batches = new Map();
      for (const agent of roster) {
        const mine = events.filter((event) => audienceOf(event).has(keyOf(agent)) && roleAllows(agent, event));
        if (mine.length > 0) batches.set(agent, mine);
      }
      // An item I filed in someone else's repository has no audience: nobody works
      // there and nobody took it over, so `audienceFor` answers "nobody". It stays in
      // the queue and on the panel until a session claims the item or takes the
      // repository over. There is no fallback recipient: guessing "the only session
      // that handles facts by itself" put a stranger's reply in the wrong session
      // repeatedly, so no audience means no delivery — never a guess.
      const unclaimed = events.filter((event) => audienceOf(event).size === 0).length;
      const unassociated = roster.length - batches.size;
      if (batches.size === 0) {
        // Nobody here is answered by these facts: keep them pending (no ack) so
        // they are still there when a session claims the item or takes the
        // repository over. This is the only reason left to hold anything.
        const why = [
          unclaimed > 0 ? `${unclaimed} in a repository nobody here works in or maintains` : "",
          unassociated > 0 ? `${unassociated} not on ${sourceLabel(scoped)}` : "",
        ]
          .filter(Boolean)
          .join(", ");
        log(`held ${events.length} event(s): ${why || "no session claims them"}`);
        return;
      }
      if (unclaimed > 0) {
        log(
          `${unclaimed} event(s) wait: nobody here works in or maintains their repository` +
            ` (take it over to be answered there)`,
        );
      }
      const wake = wakePlan(batches, options, {
        streak: wakeStreak,
        lastActive,
        wakes,
        now,
      });
      if (!wake.agent && wake.considered > 0) log(`no wakeup: ${wake.why}`);
      // A wake is an extra, never a condition. When it cannot happen — the
      // session is busy, the window is not open, the budget is spent — the fact
      // is still handed over at the next natural boundary. Holding it for a wake
      // that may never come starves the queue: a session that keeps running
      // long turns would never be told anything at all.
      if (!wake.agent && wake.considered > 0 && options.delivery === "wakeup") {
        log(`delivered without a wakeup: ${wake.why}`);
      }
      const waking = wake.agent ? new Set([wake.agent]) : new Set();
      const deliveredKeys = new Set();
      let delivered = 0;
      for (const [agent, mine] of batches) {
        try {
          const message = buildMessage(
            mine.length,
            formatEvents(mine, {
              ...scoped,
              woken: waking.has(agent) === true,
              autonomy: (prefs.autonomy ?? {})[keyOf(agent)] ?? "act",
            }),
            options.label,
          );
          deliver(agent, message, waking);
          for (const event of mine) deliveredKeys.add(event.key);
          delivered += 1;
        } catch (error) {
          log(`inject failed: ${describe(error)}`);
        }
      }
      const deliveredEvents = events.filter((event) => deliveredKeys.has(event.key));
      if (delivered > 0) {
        for (const key of deliveredKeys) recentlyDelivered.set(key, now);
        // Only a wake that actually happened spends the budget; a queued notice
        // never does, because it does not open a turn.
        if (wake.agent && deliveredKeys.has(wake.event.key)) {
          wakeStreak.set(wake.agent, (wakeStreak.get(wake.agent) ?? 0) + 1);
          wakes.push(now);
          // The tag tells two sessions in one workspace apart in the log: they
          // share a title, so the title alone would not say which one woke.
          log(
            `woke ${sessionLabel(wake.agent)}·${sessionTag(wake.agent)} because ${wake.event.role}:${wake.event.key}`,
          );
        }
        log(
          `injected ${deliveredEvents.length} event(s) into ${delivered} agent(s) [${options.delivery}]` +
            (deliveredEvents.length !== events.length
              ? `; ${events.length - deliveredEvents.length} held for another session`
              : "") +
            (batches.size < roster.length ? `; ${roster.length - batches.size} agent(s) not on these facts` : "") +
            (unassociated > 0 ? `; ${unassociated} not on ${sourceLabel(scoped)}` : ""),
        );
        // Only what was actually handed to a session is marked delivered; leaving
        // the rest pending is what lets the next poll deliver them.
        await ackEvents(scoped, deliveredEvents, "delivered");
        // Infrastructure failures cannot be fixed by a code change: report once.
        const infra = deliveredEvents.filter((event) => event.kind === "infra");
        if (infra.length > 0) await ackEvents(scoped, infra, "done");
      }
    } catch (error) {
      log(`poll skipped: ${describe(error)}${error?.raw ? ` [${JSON.stringify(error.raw)}]` : ""}`);
    } finally {
      polling = false;
    }
  };

  const stopTurn = (key) => {
    const timer = turnTimers.get(key);
    if (timer) clearInterval(timer);
    turnTimers.delete(key);
  };

  const startTurn = (key) => {
    if (turnTimers.has(key)) return;
    const timer = setInterval(() => {
      void poll();
    }, options.intervalMs);
    timer.unref?.();
    turnTimers.set(key, timer);
  };

  /**
   * The first session in a workspace speaks for its repository.
   *
   * Recorded on the spot as that session's subscription, so the second session
   * opened in the same folder starts with nothing. Inheriting "whatever the
   * folder points at" is how every new session ended up subscribed to a
   * repository nobody asked about; taking one from the page is one click.
   */
  const claimSubscription = (agent) => {
    const id = keyOf(agent);
    if (!id || prefs.sessionRepos?.[id]) return;
    const repo = repoOf(agent, options, repoNames);
    if (!repo) return;
    const wanted = repo.toLowerCase();
    const claimed = Object.values(prefs.sessionRepos ?? {}).some((list) =>
      (list ?? []).some((entry) => String(entry).toLowerCase() === wanted),
    );
    if (claimed) return;
    try {
      applyPrefs({ ...prefs, sessionRepos: { ...(prefs.sessionRepos ?? {}), [id]: [repo] } });
    } catch (error) {
      log(`could not subscribe to ${repo}: ${describe(error)}`);
      return;
    }
    log(
      `took ${repo} for ${sessionLabel(agent)}·${sessionTag(agent)} (the first session in this workspace)`,
    );
    writeRuntime();
  };

  /** The folder a session works in, or `null` when the host has not said yet. */
  const workspaceOf = (agent) => {
    const cwd = agent?.session?.header?.cwd;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : null;
  };

  /**
   * Give a session the takeovers recorded for its workspace.
   *
   * A session that opens in a folder the user already manages joins that list;
   * one that opens anywhere else starts empty, which is what keeps every new
   * conversation from subscribing to whatever its folder happens to point at.
   */
  const inheritWorkspace = (agent) => {
    const id = keyOf(agent);
    const cwd = workspaceOf(agent);
    if (!id || !cwd || prefs.sessionRepos?.[id]) return;
    const list = prefs.workspaceRepos?.[cwd];
    if (!Array.isArray(list) || list.length === 0) return;
    try {
      applyPrefs({ ...prefs, sessionRepos: { ...(prefs.sessionRepos ?? {}), [id]: [...list] } });
    } catch (error) {
      log(`could not restore the takeovers of ${cwd}: ${describe(error)}`);
      return;
    }
    log(`restored ${list.join(", ")} for ${sessionLabel(agent)}·${sessionTag(agent)} (${cwd})`);
  };

  const register = (agent) => {
    const key = keyOf(agent);
    if (!key || agents.has(key)) return;
    agents.set(key, agent);
    lastActive.set(agent, Date.now());
    agent.ctx.effect(() => () => {
      stopTurn(key);
      agents.delete(key);
      lastActive.delete(agent);
      wakeStreak.delete(agent);
      // Closing a conversation releases the subscription it held, so a repository
      // nobody owns stops being polled — but only when that session was the whole
      // record. A takeover the user made on purpose is also written against the
      // workspace, and that record stays: otherwise every host shutdown (which
      // disposes every agent context too) would wipe the list, and the user would
      // find an empty panel after each restart with no way to get the original
      // back. See `subscriptionAfterClose`.
      const next = subscriptionAfterClose(prefs, key, workspaceOf(agent));
      if (next) {
        try {
          applyPrefs(next);
        } catch {
          // Teardown must not fail because an overlay cannot be re-merged.
        }
      }
    });
    inheritWorkspace(agent);
    claimSubscription(agent);
  };

  writeRuntime();
  const listLive = () => {
    try {
      return ctx.agents.list();
    } catch {
      return [];
    }
  };
  const adopted = [];
  for (const agent of listLive()) {
    register(agent);
    adopted.push(agent);
  }
  ctx.on("agent/created", (payload = {}) => {
    debug(`created ${keyOf(payload.agent)}`);
    register(payload.agent);
  });
  const subscribedNow = polledRepos();
  // Ask once at startup, off the load path: a panel that opens before the first
  // poll must not claim the machine has no `gh` — it has not looked yet.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      try {
        refreshSetup();
      } catch {
        // A probe never breaks the host.
      }
    }, 1_500);
    return () => clearTimeout(timer);
  });
  log(
    `started: ${agents.size} agent(s), poll every ${pollLabel(options.intervalMs)} ` +
      `while a turn runs, delivery ${options.delivery}, cleaning ${options.clear}` +
      `${subscribedNow.length ? `, polling ${subscribedNow.join(", ")}` : ", nothing owned yet"}`,
  );
  if (options.wakeOnIdle) {
    log(
      `wakeOn ${options.wakeOn.join(",")} is idle: delivery is ${options.delivery}, so those roles only queue`,
    );
  }

  // A turn is the only thing that makes the inbox worth reading: poll when one
  // starts, re-poll while a long one runs, poll once more when it ends. An idle
  // session costs no subprocess and no network — that is the point of owning the
  // schedule here instead of running a fixed timer.
  ctx.on("agent/status", ({ agent: incoming, status } = {}) => {
    const key = keyOf(incoming);
    const agent = key ? agents.get(key) : undefined;
    debug(`status ${key} -> ${status} (${agent ? "known" : "unknown"}, ${agents.size} registered)`);
    if (!agent) return;
    lastActive.set(agent, Date.now());
    if (status === "running") {
      startTurn(keyOf(agent));
      void poll();
    } else if (status === "idle") {
      stopTurn(keyOf(agent));
      // The turn is over, which is the first moment a wakeup may open a new one.
      // Ask the queue for the facts this session was given but never acknowledged.
      void poll({ afterIdle: true });
    }
  });

  // A human message is a turn boundary we can see without watching status, and
  // it restarts the wake budget (the rule tool-jobs' maxConsecutiveWakes uses).
  ctx.on("session/event", (session, event) => {
    if (event?.type !== "user/message") return;
    if (event.data?.source?.kind !== "user") return;
    debug(`user message in ${session?.id}`);
    const key = session?.id ?? keyOf({ session });
    const agent = key ? agents.get(key) : undefined;
    if (!agent) return;
    wakeStreak.delete(agent);
    lastActive.set(agent, Date.now());
    startTurn(key);
    void poll();
  });

  // Adopting live agents is not enough: one that is mid-turn when the plugin
  // loads would otherwise sit there until its next status event, which for a
  // long turn never comes. Give those a schedule and read once, so a reload
  // does not look like a plugin that stopped working.
  const midTurn = adopted.filter((agent) => agent?.status === "running");
  for (const agent of midTurn) startTurn(keyOf(agent));
  if (adopted.length > 0) {
    log(`adopted ${adopted.length} live agent(s), ${midTurn.length} mid-turn`);
  }

  // A wakeup is the one reason to read the source while nothing is happening.
  // Without this, no poll would ever run after a session went idle — the only
  // timer follows a turn — so the mode could not fire while you were away. In
  // quiet mode an idle session still costs nothing, which is the point of that
  // mode; the read is paid for only when the plugin is allowed to open a turn.
  const watchesWhileIdle = options.delivery === "wakeup" && options.wakeOn.length > 0 && options.wakesPerHour > 0;
  if (watchesWhileIdle) {
    const heartbeat = setInterval(() => void poll(), options.intervalMs);
    heartbeat.unref?.();
    ctx.effect(() => () => clearInterval(heartbeat));
    log(`watching while idle: poll every ${pollLabel(options.intervalMs)} so a wakeup can happen`);
  }

  ctx.effect(() => () => {
    for (const key of [...turnTimers.keys()]) stopTurn(key);
    agents.clear();
  });

  /** An item name, from a bare identity or from any key that carries one. */
  const claimableIdentity = (raw) => {
    const identity = itemIdentity(String(raw ?? "").trim());
    return /^[^\s#/]+\/[^\s#/]+#[a-z]+:\d+$/u.test(identity) ? identity : null;
  };

  /**
   * The one place a session can say "that item is mine" without the page.
   *
   * A reply to an issue I filed arrives in a repository nobody here works in and
   * nobody took over, so the routing rules have nothing to go on and the fact
   * waits in the queue. The session that filed the issue is the only one that
   * knows it did, so it says so once and gets the answer.
   */
  const claimFor = (sessionId, item, action = "claim") => {
    const identity = claimableIdentity(item);
    if (!identity) {
      return {
        ok: false,
        text: `Not an item: ${item ?? "(empty)"}. Pass owner/name#issue:527 (a longer queue key works too).`,
      };
    }
    if (!sessionId) return { ok: false, text: "No session here, so there is nobody to claim it for." };
    const next = preferenceNext(prefs, action, identity, { sessionId });
    if (!next) return { ok: false, text: `Nothing to ${action} for ${identity}.` };
    try {
      applyPrefs(next);
    } catch (error) {
      return { ok: false, text: `Could not save the claim: ${describe(error)}` };
    }
    const text =
      action === "unclaim"
        ? `${identity} is back in the queue: nobody here is answered about it.`
        : `${identity} is yours. Its next fact is delivered to this session instead of waiting in the queue.`;
    log(`inbox_claim ${action} ${identity} for ${sessionId}`);
    return { ok: true, text };
  };

  // The page is the mouse version of this; a session that filed an issue needs the
  // keyboard version, because by the time the answer arrives it cannot see a page.
  let toolReady = false;
  const registerClaimTool = () => {
    if (toolReady) return;
    let tools = null;
    try {
      tools = ctx.tools ?? null;
    } catch {
      tools = null;
    }
    if (!tools || typeof tools.register !== "function") return;
    toolReady = true;
    try {
      ctx.effect(() =>
        tools.register({
          name: "inbox_claim",
          description:
            "Claim one GitHub item (owner/name#issue:527) for this session, so its next change is delivered here instead of waiting in the queue. Use action 'unclaim' to release it.",
          parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
              item: {
                type: "string",
                description: "The item to claim: owner/name#issue:527. A queue key for the same item also works.",
              },
              action: {
                type: "string",
                enum: ["claim", "unclaim"],
                description: "Defaults to claim.",
              },
            },
            required: ["item"],
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: { text: { type: "string" } },
            },
            render: (_args, value) => [{ type: "text", text: String(value?.text ?? "") }],
          },
          async execute(args, exec) {
            const said = claimFor(keyOf(exec?.agent), args?.item, args?.action ?? "claim");
            return { text: said.text };
          },
        }),
      );
    } catch (error) {
      toolReady = false;
      log(`could not register inbox_claim: ${describe(error)}`);
    }
  };
  registerClaimTool();

  // The page reads this route: it is the same origin as the GUI, so the view
  // needs no CORS, no second port, and no credentials. `webServer` is optional
  // and may activate after this plugin, so the first poll retries once.
  let routeReady = false;
  const registerStatusRoute = () => {
    if (routeReady) return;
    let server;
    try {
      server = ctx.webServer;
    } catch {
      // The optional service is not mounted yet; a later poll tries again.
      return;
    }
    if (!server || typeof server.register !== "function") return;
    routeReady = true;
    let served = 0;
    let refusedCount = 0;
    // The host's own admission service, when this DSH has one. Read once: the
    // service does not come and go while the routes stay registered.
    let connection = null;
    try {
      connection = ctx.connection ?? null;
    } catch {
      connection = null;
    }
    // A caller that is not the host page tells us nothing useful, but its
    // headers tell us why the gate said no -- only when it first happens, and
    // every tenth after, so a stray client cannot flood the log.
    const whyRefused = (request) => {
      const said = (name) => {
        try {
          return request?.headers?.get?.(name) ?? "-";
        } catch {
          return "?";
        }
      };
      return `site ${said("sec-fetch-site")}, mode ${said("sec-fetch-mode")}, origin ${said("origin")}, referer ${said("referer")}`;
    };
    // One answer for every caller that is not the host's page: no detail about
    // what exists here, and no hint that a setting was within reach.
    const refused = (status = 403) =>
      new Response(
        `${JSON.stringify({ ok: false, error: status === 401 ? "not signed in" : "not this page" })}\n`,
        {
          status,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      );
    const refusalOf = (request, peer) => admissionVerdict(request, { connection, peer });
    const turnAway = (request, peer) => {
      const verdict = refusalOf(request, peer);
      if (verdict === null) return null;
      refusedCount += 1;
      if (refusedCount === 1 || refusedCount % 10 === 0) {
        log(`status refused ${refusedCount} time(s): ${verdict} ${whyRefused(request)}`);
      }
      return refused(verdict);
    };
    try {
      ctx.effect(() =>
        server.register({
          kind: "exact",
          path: UI_ROUTE,
          resource: async (request, peer) => {
            served += 1;
            // Only the page the host serves reads this: another tab on the same
            // machine must not learn which repositories this instance watches.
            const turnedAway = turnAway(request, peer);
            if (turnedAway) return turnedAway;
            // Which session asked decides what is shown: two sessions in
            // different repositories must not read the same list.
            let sessionId = null;
            try {
              sessionId = new URL(request.url).searchParams.get("session");
            } catch {
              sessionId = null;
            }
            // One line per read is too loud for a 20 s poll; the first read and
            // every tenth after it still prove which origin asked — and the
            // first one records what the page actually sends, so the gate can
            // tighten on evidence instead of on a guess.
            if (served === 1 || served % 10 === 0) {
              let origin = "none";
              try {
                origin = request?.headers?.get?.("origin") ?? "none";
              } catch {
                origin = "unreadable";
              }
              log(`status read ${served} time(s), origin ${origin}, session ${sessionId ?? "-"}`);
              if (served === 1) log(`status headers: ${whyRefused(request)}`);
            }
            return new Response(`${JSON.stringify(uiPayload(sessionId))}\n`, {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              },
            });
          },
        }),
      );
      // The page changes behaviour here. Routes answer GET/HEAD only, so the
      // change travels in the query string and carries the per-process token:
      // without it, any local page could rewrite how this instance behaves.
      ctx.effect(() =>
        server.register({
          kind: "exact",
          path: PREFS_ROUTE,
          resource: async (request, peer) => {
            const reply = (status, body) =>
              new Response(`${JSON.stringify(body)}\n`, {
                status,
                headers: {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                },
              });
            let url;
            try {
              url = new URL(request.url);
            } catch {
              return reply(400, { ok: false, error: "unreadable request" });
            }
            // Changing this instance is the host page's privilege twice over:
            // it must be that page, and it must carry this process's token.
            const turnedAway = turnAway(request, peer);
            if (turnedAway) return turnedAway;
            if (url.searchParams.get("token") !== uiToken) {
              return reply(403, { ok: false, error: "token" });
            }
            const action = url.searchParams.get("set") ?? "";
            const value = url.searchParams.get("value") ?? "";
            const sessionId = url.searchParams.get("session") || null;
            // Which repository the session lives in, so "subscribe my repo" and
            // "unsubscribe the last one" know what the default is.
            const sessionRepo = sessionId ? repoOf(agents.get(sessionId)) : null;
            try {
              if (action === "fixscope") {
                // The one step a checklist row can perform for the user: GitHub's
                // device flow needs their approval, nothing else. Answers with the
                // code as soon as `gh` prints it, so the page never says "cliked".
                // A second click joins the flow already running instead of
                // starting a second `gh` that would print a different code.
                const fix = await scopeFixer.request({ cwd: options.cwd, env: process.env });
                return reply(200, { ok: true, fix, status: uiPayload(sessionId) });
              }
              if (action === "reset") {
                persistPrefs({});
                prefs = {};
                Object.assign(options, mergeConfig(baseConfig));
                log("preferences reset to the profile");
                writeRuntime();
                return reply(200, { ok: true, status: uiPayload(sessionId) });
              }
              if (action === "update") {
                // Install the version the background check found. The click is the
                // decision; the install runs in this process and the page follows
                // it through `status.updateJob`. No restart is attempted: the host
                // is the only thing that can reload its own plugins.
                const target = updateInfo?.latest ?? null;
                if (updateInfo?.behind !== true || !/^\d+\.\d+\.\d+$/u.test(String(target ?? ""))) {
                  return reply(400, {
                    ok: false,
                    error: "no newer version is known",
                    status: uiPayload(sessionId),
                  });
                }
                const job = startUpdate(target);
                return reply(job.state === "failed" ? 400 : 200, {
                  ok: job.state !== "failed",
                  job,
                  status: uiPayload(sessionId),
                });
              }
              if (action === "detect") {
                // A reading, not a decision: the repositories this machine's open
                // folders already point at. Asking takes nothing over.
                const candidates = detectCandidates([...agents.values()], {
                  ...options,
                  owned: polledRepos(),
                });
                return reply(200, { ok: true, candidates, status: uiPayload(sessionId) });
              }
              const next = preferenceNext(prefs, action, value, {
                ...options,
                sessionId,
                sessionRepo,
                workspace: sessionId ? workspaceOf(agents.get(sessionId)) : null,
              });
              if (next === null) {
                return reply(400, { ok: false, error: `unknown setting: ${action || "-"}` });
              }
              applyPrefs(next);
            } catch (error) {
              return reply(400, { ok: false, error: describe(error) });
            }
            log(`preference: ${action} ${value || ""} (session ${sessionId ?? "-"}) → delivery ${options.delivery}, repos ${(options.repos ?? []).join(",") || "-"}`);
            writeRuntime();
            return reply(200, { ok: true, status: uiPayload(sessionId) });
          },
        }),
      );
      // The page cannot write to the log itself, and where it can paint matters
      // when the shell clips or transforms its panels: let it report facts.
      ctx.effect(() =>
        server.register({
          kind: "exact",
          path: CLIENT_LOG_ROUTE,
          resource: async (request, peer) => {
            // The log is not a surface for other pages: only our own may write
            // to it, or any local tab could fill it with whatever it likes.
            const turnedAway = turnAway(request, peer);
            if (turnedAway) return turnedAway;
            // Routes answer GET/HEAD only, so the page reports through the query
            // string; a JSON body is still accepted when a caller sends one.
            let message = null;
            try {
              message = new URL(request.url).searchParams.get("m");
            } catch {
              message = null;
            }
            if (message === null) {
              try {
                const body = await request.json();
                message = body?.message ?? null;
              } catch {
                message = null;
              }
            }
            log(`client: ${String(message ?? "no message").slice(0, 400)}`);
            return new Response(null, { status: 204 });
          },
        }),
      );
      log(`status route ready: ${UI_ROUTE}`);
    } catch (error) {
      // A duplicate path is a composition mistake, not a reason to stop polling.
      log(`status route not registered: ${describe(error)}`);
    }
  };
  registerStatusRoute();

  // Read once on load for a turn already in flight: adoption alone would leave
  // the row stale until the next status event, which a long turn never sends.
  if (midTurn.length > 0) void poll();
}

/**
 * Hand one notice to one agent. Both paths take the whole message object: DSH
 * journals whatever it is given, so a stripped `{ content, source }` replays as a
 * user event with no id and no role and makes the stored session unreadable.
 * `waking` is the set from `wakeTargets`: those agents get `followup` (queues a
 * prompt and wakes the driver), the rest get `inject` (adds context the model
 * reads at its next step, without waking anything — so it is safe mid-turn).
 */
export function deliver(agent, message, waking) {
  if (waking.has(agent)) agent.followup(message);
  else agent.inject(message);
}

/**
 * Decide whether this poll may open a turn, and for which event.
 *
 * A wakeup is the only way this plugin spends the user's attention without being
 * asked, so six independent gates must all pass: the mode must allow it
 * (`delivery: wakeup`), the session must not have asked to be left alone
 * (autonomy never blocks a wake — whether a turn opens belongs to delivery;
 * `confirm` only changes what the notice says), the event's role must be one the user listed
 * (`wakeOn`, empty by default), the session must not be mid-turn (`followup`
 * queues a prompt and wakes the driver, so a running session would collect one
 * queued turn per poll and hear nothing until the current one ends), the session
 * must have been quiet for `wakeAfterIdleMs`, and both the per-session streak and
 * the rolling `wakesPerHour` budget must have room. Anything refused is reported
 * in `why` so the log can answer "凭什么".
 */
export function wakePlan(batches, options, state = {}) {
  const none = (why, considered = 0) => ({ agent: null, event: null, why, considered });
  if ((options?.delivery ?? DEFAULTS.delivery) !== "wakeup") return none("not-requested");
  const wakeOn = options?.wakeOn ?? DEFAULTS.wakeOn;
  if (!Array.isArray(wakeOn) || wakeOn.length === 0) return none("no-role");
  const now = state.now ?? Date.now();
  const streak = state.streak ?? new Map();
  const lastActive = state.lastActive ?? new Map();
  const wakes = state.wakes ?? [];
  const perHour = options?.wakesPerHour ?? DEFAULTS.wakesPerHour;
  const cap = options?.maxConsecutiveWakes ?? DEFAULTS.maxConsecutiveWakes;
  const idleMs = options?.wakeAfterIdleMs ?? DEFAULTS.wakeAfterIdleMs;

  // Opening a turn is expensive and public: whoever gets it suddenly starts
  // working. Several sessions can subscribe to one repository, so "the session
  // on this repository" is not an answer by itself. The one you spoke to last
  // takes it — the wakeup only fires once every session has been quiet for
  // `wakeAfterIdleMs`, so that session is the one you were working in when you
  // walked away, not an arbitrary choice.
  const watchers = new Map();
  for (const [agent, events] of batches ?? []) {
    for (const event of events) {
      const repo = event.repo ?? "";
      if (!watchers.has(repo)) watchers.set(repo, new Set());
      watchers.get(repo).add(agent);
    }
  }

  const ownerOf = (repo) => {
    let best = null;
    let bestAt = -1;
    for (const watcher of watchers.get(repo) ?? []) {
      const at = lastActive.get(watcher) ?? 0;
      const name = keyOf(watcher) ?? "";
      if (at > bestAt || (at === bestAt && best && name < (keyOf(best) ?? ""))) {
        best = watcher;
        bestAt = at;
      }
    }
    return best ? (keyOf(best) ?? null) : null;
  };

  const recentWakes = wakes.filter((at) => now - at < 60 * 60 * 1000).length;
  let considered = 0;
  let why = "no-match";
  for (const [agent, events] of batches ?? []) {
    for (const event of events) {
      const role = event.role ?? "any";
      if (!wakeOn.includes(role)) continue;
      considered += 1;
      const repo = event.repo ?? "";
      const key = keyOf(agent);
      const owner = ownerOf(repo);
      if (owner && key !== owner) {
        // One turn per repository per poll: the other subscribers of the same
        // repository stay queued, and the event is not spent on them.
        why = "not-recent";
        continue;
      }
      if (recentWakes >= perHour) {
        why = "hourly-budget";
        continue;
      }
      if ((streak.get(agent) ?? 0) >= cap) {
        why = "streak";
        continue;
      }
      // A turn in flight is not a wakeup opportunity: `followup` queues a prompt
      // for the *next* turn and wakes the driver, so waking a running session
      // piles one queued turn per poll and says nothing until the current turn
      // ends. The injection path already reaches it at its next step — so while
      // an agent runs, the fact is injected, never queued as another turn.
      if (agent.status === "running") {
        why = "running";
        continue;
      }
      if (now - (lastActive.get(agent) ?? 0) < idleMs) {
        why = "not-idle";
        continue;
      }
      return { agent, event, why: "ok", considered };
    }
  }
  return none(why, considered);
}

/** A stable, human-readable name for a session in the log. */
export function sessionLabel(agent) {
  const header = agent?.session?.header ?? {};
  // The title is what the session list shows ("主维护", "本地修复"); a workspace
  // path is a fallback, and two sessions in one workspace then read the same —
  // which is why the page adds a short id to every name it offers.
  const title = typeof header.title === "string" ? header.title.trim() : "";
  if (title.length > 0) return title;
  const cwd = header.cwd ?? null;
  if (typeof cwd === "string" && cwd.length > 0) {
    const parts = cwd.replace(/[\\/]+$/u, "").split(/[\\/]/u);
    return parts[parts.length - 1] || cwd;
  }
  return agent?.session?.id ?? "session";
}

/** The last four characters of a session id: enough to tell twins apart. */
export function sessionTag(agent) {
  const id = keyOf(agent) ?? "";
  return id.length > 4 ? id.slice(-4) : id;
}

/** `owner/name` a session workspace points at, cached for a short while. */
export function repoOf(agent, options, cache = new Map(), now = Date.now()) {
  // Cache by session id: two events about one agent hand in different objects for
  // the same session, and a cache keyed by object identity would miss every time.
  const id = keyOf(agent) ?? agent;
  const hit = cache.get(id);
  if (hit && now - hit.at < REPO_TTL_MS) return hit.repo;
  const cwd = agent?.session?.header?.cwd ?? options?.cwd ?? DEFAULTS.cwd;
  const repo = detectRepo(cwd);
  cache.set(id, { repo, at: now });
  return repo;
}

/**
 * The branch a session's workspace has checked out, or `null` when it has none
 * (a plain directory, a detached HEAD, no git). This is the only thing that tells
 * two sessions in one repository apart: the GitHub identity is shared, the folder
 * may be shared, but a checkout is on one branch at a time.
 *
 * Cached with the same window as `repoOf`: a branch changes on checkout, which is
 * a deliberate act, and a stale answer only means one poll routes by the previous
 * branch.
 */
export function branchOf(agent, options, cache = new Map(), now = Date.now(), read = readBranch) {
  const id = keyOf(agent) ?? agent;
  const hit = cache.get(id);
  if (hit && now - hit.at < REPO_TTL_MS) return hit.branch;
  const cwd = agent?.session?.header?.cwd ?? options?.cwd ?? DEFAULTS.cwd;
  let branch = null;
  try {
    branch = read(cwd);
  } catch {
    branch = null;
  }
  cache.set(id, { branch, at: now });
  return branch;
}

/** `git rev-parse --abbrev-ref HEAD` in `cwd`, or `null` when it is not a branch. */
function readBranch(cwd) {
  const answer = execFileSync("git", ["-C", String(cwd ?? "."), "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  // A detached HEAD answers "HEAD", which names no branch: that session cannot be
  // told apart from another one in the same repository.
  return answer && answer !== "HEAD" ? answer : null;
}

/**
 * Whether one event belongs in one session. Two facts decide it independently:
 * the session's workspace points at the repository the event came from, and the
 * host accepts the event's role. `role: "any"` always passes the role check —
 * the source could not attribute it to an identity relationship.
 */
// Which audience a fact belongs to. Repository-tier facts are the maintainer's
// ledger; item-tier facts answer whoever is working in that repository.
export function eventTier(event = {}) {
  const kind = event?.kind ?? "";
  // A run says which branch it ran on (`ledger`, from `isLedgerBranch`): the
  // default branch is the repository's own state and belongs to whoever maintains
  // it; a pull request's branch is that author's work in progress and belongs to
  // the session on that branch. Without the distinction, every session's push was
  // reported to the maintainer — and to the session itself when it maintained the
  // repository, which is an echo of its own action.
  if (kind === "ci" || kind === "recovered") return event?.ledger === false ? "item" : "repo";
  return kind === "security" ? "repo" : "item";
}

/**
 * The stable identity of an item fact: `owner/name#kind:number`, without the digest.
 *
 * A key grows a digest every time the item changes (`…:issue:527:mine:openc6`), so a
 * claim written against it would expire on the first reply. The slot in front of the
 * digest names the item itself, which is what a session claims.
 */
export function itemIdentity(key) {
  const { repo, inner } = splitKey(key);
  const found = /^([a-z]+):(\d+)(?::|$)/u.exec(inner);
  if (repo && found) return `${repo}#${found[1]}:${found[2]}`;
  return String(key ?? "");
}

export function audienceFor(
  tier,
  repo,
  agents = [],
  { owns = () => false, repoNames = new Map(), branches = new Map(), branch = null, claim = null } = {},
) {
  const key = (agent) => keyOf(agent);
  const wanted = String(repo ?? "").toLowerCase();
  // A claim is a session saying out loud "that item is mine"; everything below is
  // inference from where a session works or what it took over. Say-so wins.
  if (tier !== "repo" && claim) return [claim];
  // A source that names no repository (a custom poll command) is instance-wide:
  // there is nothing to compare, so every session is a legitimate reader.
  if (!wanted) return agents.map(key);
  if (tier === "repo") return agents.filter((agent) => owns(agent)).map(key);
  const working = agents.filter(
    (agent) => String(repoNames.get(key(agent)) ?? "").toLowerCase() === wanted,
  );
  // Two sessions in one repository is the normal case on this machine: one pushed
  // a branch and opened a pull request, the other maintains the repository from
  // the default branch. The branch each one has checked out is what tells them
  // apart, so a fact that names a branch goes to the sessions on it. Falling back
  // to every session working there is safe: a wrong recipient is worse than a
  // second reader, and the owner is the only certain reader when no checkout
  // matches.
  if (branch) {
    const onBranch = working.filter((agent) => String(branches.get(key(agent)) ?? "") === branch);
    if (onBranch.length > 0) return onBranch.map(key);
  }
  if (working.length > 0) return working.map(key);
  const owners = agents.filter((agent) => owns(agent));
  if (owners.length > 0) return owners.map(key);
  // Nobody works there and nobody maintains it: nobody is answered. Handing the fact
  // to whoever spoke last puts another session's repository in this session's turn,
  // which is a wrong answer dressed as a delivery. It stays in the queue and on the
  // panel; a session that wants those replies takes the repository over.
  return [];
}

/**
 * Whether an event's role may be told to a session at all.
 *
 * An event nobody was named in (`role: "any"`) is never filtered: it belongs to
 * whoever it reaches by place. The rest are filtered by the instance's `roles`
 * list — an empty list means the instance takes every role, and a session that
 * watches a repository does not thereby become its reviewer.
 */
export function roleAllowed(roles, event) {
  const wanted = Array.isArray(roles) ? roles : [];
  if (wanted.length === 0) return true;
  const role = event?.role ?? "any";
  return role === "any" || wanted.includes(role);
}

/**
 * Whether this request may reach the instance: `401`/`403` to refuse, `null` to
 * let it through.
 *
 * The host knows better than we can. Where DSH exposes
 * `connection.requestRejection`, that applies the Host/Origin fence and then
 * checks the caller's signed browser or API credential, so it refuses a
 * rebound hostname, a cross-site page, and a bare client that has no session at
 * all — and admits the GUI, including the desktop shell, which forwards the
 * page's own fetch over its IPC bridge with the browser's credentials attached.
 *
 * DSH 0.2.x does not expose `requestRejection`. There the web server admits the
 * request before it reaches a route and hands the resulting `PeerScope` to the
 * resource; a Peer is the host's own answer and is accepted first. When a Peer
 * is not available but `connection.admit` is, that is the same admission in its
 * public `PeerAdmission` shape. When none of these can vouch for a caller, this
 * refuses: a request header is not a credential, and a local process can forge
 * one. There is no weaker path worth keeping — an instance whose host cannot
 * vouch for a caller has nobody to let in.
 */
export function admissionVerdict(request, { connection = null, peer = null } = {}) {
  // The web server already ran its admission for this request and handed us the
  // Peer it admitted. Nothing a header says can outrank that.
  if (peer) return null;

  const judge = connection && typeof connection.requestRejection === "function" ? connection.requestRejection : null;
  if (judge) {
    let verdict;
    try {
      verdict = judge.call(connection, request);
    } catch {
      return 403;
    }
    if (verdict === 401 || verdict === 403) return verdict;
    return null;
  }

  // DSH 0.2.x: the same host admission exposed as `admit()`.
  if (connection && typeof connection.admit === "function") {
    let verdict;
    try {
      verdict = connection.admit({
        headers: request?.headers ?? {},
        method: request?.method,
        url: request?.url,
        signal: request?.signal,
      });
    } catch {
      return 403;
    }
    if (verdict && verdict.peer) return null;
    if (verdict && verdict.rejection === 401) return 401;
    return 403;
  }

  return 403;
}

function sourceLabel(options) {
  const repos = options?.repos?.length ? options.repos : options?.repo ? [options.repo] : [];
  return repos.length > 0 ? repos.join(", ") : "this workspace";
}

export function mergeConfig(config) {
  const given = config ?? {};
  if (given.wake !== undefined) {
    throw new Error(
      'inbox-bridge: `wake` was replaced by `delivery` — set `delivery: "quiet"` (queue only) or `delivery: "wakeup"` (also open one turn), and delete `wake`',
    );
  }
  const delivery = given.delivery ?? DEFAULTS.delivery;
  if (delivery !== "quiet" && delivery !== "wakeup") {
    throw new Error(
      `inbox-bridge: \`delivery\` must be "quiet" or "wakeup", got ${JSON.stringify(delivery)}`,
    );
  }
  const maxConsecutiveWakes = given.maxConsecutiveWakes ?? DEFAULTS.maxConsecutiveWakes;
  if (!Number.isInteger(maxConsecutiveWakes) || maxConsecutiveWakes < 0) {
    throw new Error(
      `inbox-bridge: \`maxConsecutiveWakes\` must be a non-negative integer, got ${JSON.stringify(maxConsecutiveWakes)}`,
    );
  }
  const repo = given.repo ?? detectRepo(given.cwd ?? DEFAULTS.cwd);
  const repos = given.repos ?? DEFAULTS.repos;
  if (!Array.isArray(repos) || repos.some((entry) => typeof entry !== "string")) {
    throw new Error(
      `inbox-bridge: \`repos\` must be an array of "owner/name", got ${JSON.stringify(repos)}`,
    );
  }
  const watched = repos.length > 0 ? repos : repo ? [repo] : [];
  for (const entry of watched) {
    if (!/^[\w.-]+\/[\w.-]+$/u.test(entry)) {
      throw new Error(`inbox-bridge: not an "owner/name" repository: ${JSON.stringify(entry)}`);
    }
  }
  const identity = { ...DEFAULTS.identity, ...(given.identity ?? {}) };
  if (identity.kind !== "user" && identity.kind !== "app") {
    throw new Error(
      `inbox-bridge: \`identity.kind\` must be "user" or "app", got ${JSON.stringify(identity.kind)}`,
    );
  }
  if (identity.kind === "app" && !identity.token && !identity.tokenEnv) {
    throw new Error(
      'inbox-bridge: `identity.kind: "app"` needs a token — set `identity.token` or `identity.tokenEnv`',
    );
  }
  const roles = given.roles ?? DEFAULTS.roles;
  if (!Array.isArray(roles) || roles.some((role) => typeof role !== "string")) {
    throw new Error(
      `inbox-bridge: \`roles\` must be an array of role names, got ${JSON.stringify(roles)}`,
    );
  }
  const wakeOn = given.wakeOn ?? DEFAULTS.wakeOn;
  if (!Array.isArray(wakeOn) || wakeOn.some((role) => typeof role !== "string")) {
    throw new Error(
      `inbox-bridge: \`wakeOn\` must be an array of role names, got ${JSON.stringify(wakeOn)}`,
    );
  }
  // `wakeOn` only has an effect in wakeup mode, and the two keys can legitimately
  // disagree: the page changes one choice at a time, so a profile that names
  // roles next to a page that picked `quiet` is a normal intermediate state.
  // Rejecting the whole config there would silently drop the page's other
  // choices too — the queue then skips repositories nobody asked it to skip.
  // Keep the roles, mark them idle, and let the startup line say why.
  const wakeOnIdle = wakeOn.length > 0 && delivery !== "wakeup";
  const intervalMs = given.intervalMs ?? DEFAULTS.intervalMs;
  if (!Number.isInteger(intervalMs) || intervalMs < 5_000) {
    throw new Error(
      `inbox-bridge: \`intervalMs\` is the in-turn poll interval and must be an integer >= 5000, got ${JSON.stringify(intervalMs)}`,
    );
  }
  const wakeAfterIdleMs = given.wakeAfterIdleMs ?? DEFAULTS.wakeAfterIdleMs;
  if (!Number.isInteger(wakeAfterIdleMs) || wakeAfterIdleMs < 0) {
    throw new Error(
      `inbox-bridge: \`wakeAfterIdleMs\` must be a non-negative integer, got ${JSON.stringify(wakeAfterIdleMs)}`,
    );
  }
  const wakesPerHour = given.wakesPerHour ?? DEFAULTS.wakesPerHour;
  if (!Number.isInteger(wakesPerHour) || wakesPerHour < 0) {
    throw new Error(
      `inbox-bridge: \`wakesPerHour\` must be a non-negative integer, got ${JSON.stringify(wakesPerHour)}`,
    );
  }
  // `all` used to mean "clear the whole account". Marking other repositories'
  // notifications read is outside what this instance watches, so it is gone;
  // a profile that still says `all` keeps working as `repo`.
  const requested = given.clear ?? DEFAULTS.clear;
  const clear = requested === "all" ? "repo" : requested;
  if (!["off", "repo"].includes(clear)) {
    throw new Error(
      `inbox-bridge: \`clear\` must be "off" or "repo", got ${JSON.stringify(requested)}`,
    );
  }
  // A profile written for the browser archiver still carries
  // `sweep: { args: ["…clear-inbox.mjs"], when: … }`. Reading a thread used to be
  // a page action; it is an API call now, so the key means nothing and is ignored
  // rather than refused — a shared template must still load.
  // A profile written by an older version may still name `primary`. It no longer
  // means anything — the session you spoke to last takes a wakeup — and refusing
  // the whole config over a dead key would be worse than ignoring it, so it is
  // dropped rather than validated.
  if (given.primary !== undefined) delete given.primary;
  if ("sweep" in given) delete given.sweep;
  if ("signInCooldownMs" in given) delete given.signInCooldownMs;
  if ("signIn" in given) delete given.signIn;
  return {
    ...DEFAULTS,
    ...given,
    repo,
    repos: watched,
    delivery,
    identity,
    roles,
    clear,
    wakeOn,
    wakeOnIdle,
    intervalMs,
    wakeAfterIdleMs,
    wakesPerHour,
    maxConsecutiveWakes,
    poll: { ...DEFAULTS.poll, ...(given.poll ?? {}) },
    ack: { ...DEFAULTS.ack, ...(given.ack ?? {}) },
  };
}

/** `owner/name` from `git remote get-url origin`, or null when not connected. */
export function detectRepo(cwd) {
  try {
    const url = String(
      execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ).trim();
    const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/u.exec(url);
    return match ? `${match[1]}/${match[2]}` : null;
  } catch {
    return null;
  }
}

async function pollEvents(options) {
  // One budget, spent inside: the fetch gets ours minus a margin so its own
  // timeout message is the one that reaches the log. The outer kill is a
  // backstop for a process that ignores its budget entirely.
  const budget = Math.max(5_000, (options.timeoutMs ?? 120_000) - 5_000);
  // `reRaise` is set for the single poll that follows a session going idle: a fact
  // handed into a turn that has since ended has not reached anybody acting on it,
  // and waiting six hours to say so again is what made a maintainer's pull request
  // invisible for a day.
  const stdout = await runCommand(
    options.poll,
    { ...options, pollBudgetMs: budget },
    options.reRaise ? { INBOX_RE_RAISE: "1" } : {},
  );
  const payload = JSON.parse(stdout);
  const events = Array.isArray(payload?.events) ? payload.events : [];
  return {
    events: events.filter((event) => event && typeof event.key === "string"),
    skipped: payload?.skipped ?? null,
    cleared: Array.isArray(payload?.cleared) ? payload.cleared.length : 0,
    clearFailed: Array.isArray(payload?.clearFailed) ? payload.clearFailed : [],
  };
}

async function ackEvents(options, events, status) {
  if (events.length === 0) return;
  try {
    await runCommand(options.ack, options, {
      INBOX_BRIDGE_KEYS: JSON.stringify(events.map((event) => event.key)),
      ...(status === "done" ? { INBOX_BRIDGE_DONE: "1" } : {}),
    });
  } catch (error) {
    // Bookkeeping must not turn into a notification loop: the in-memory guard
    // above suppresses this key until resurfaceMs even when the ack fails.
    log(`ack failed (${status}): ${describe(error)}`);
  }
}

function identityEnv(identity) {
  if (!identity) return {};
  const token = identity.token ?? (identity.tokenEnv ? process.env[identity.tokenEnv] : null);
  return {
    INBOX_IDENTITY_KIND: identity.kind ?? "user",
    ...(identity.login ? { INBOX_IDENTITY_LOGIN: identity.login } : {}),
    ...(token ? { INBOX_IDENTITY_TOKEN: token } : {}),
  };
}

/**
 * Shape the many ways a spawn fails into one object the log can describe.
 *
 * Three different events end up here — this plugin's own budget running out, a
 * command answering non-zero with words worth keeping, and a host that refuses
 * or cuts the spawn before the callback ever runs — and `message` alone cannot
 * tell them apart. That is how 91 timeouts read as "Command failed" and looked
 * like a crashed script for two and a half days.
 */
export function commandFailure(error, { stdout = "", stderr = "" } = {}, options = {}) {
  const detail = (stderr || stdout || "").trim().slice(0, 200);
  // A kill for the elapsed budget is not the command failing: it never got to
  // answer. Say which budget, because "Command failed" hid this for so long.
  const seconds = Math.round((options.timeoutMs ?? 0) / 100) / 10;
  const killedForBudget = error?.killed === true || error?.signal === "SIGTERM";
  // `spawnSync … ETIMEDOUT` comes from the host wrapping child_process with a cap
  // of its own; blaming our budget there would misreport who ended the run.
  const cutByHost = error?.code === "ETIMEDOUT" && !killedForBudget;
  const failure = new Error(
    killedForBudget
      ? `the poll did not finish inside ${seconds}s`
      : cutByHost
        ? `the poll was cut off by the host before it finished (budget ${seconds}s)`
        : `${error?.message ?? "the command failed"}${detail ? `: ${detail}` : ""}`,
  );
  // Exit codes are part of the command contract: 2 means "this command needs a
  // person once", which is not the same problem as a crashed command.
  if (typeof error?.code === "number") failure.exitCode = error.code;
  // Keep the command's own words: a `--json` run may have answered while still
  // exiting non-zero, and the answer is the better evidence.
  failure.raw = {
    code: error?.code ?? null,
    signal: error?.signal ?? null,
    killed: error?.killed ?? null,
    stdout: String(stdout ?? "").length,
    stderr: String(stderr ?? "").length,
  };
  failure.stdout = stdout ?? "";
  failure.stderr = stderr ?? "";
  return failure;
}

/**
 * Where this plugin can run JS from: its own binary first, then the two paths a
 * host publishes when that binary has been replaced or moved.
 *
 * Spawning a path that no longer exists does not fail quietly — Node emits an
 * `error` event on the child, and an unhandled one ends the process that owns
 * it. That happened in the host when the sign-in window was first opened on a
 * machine whose app had been reinstalled elsewhere.
 */
export function hostRuntime({ exists = existsSync, runtime = process.execPath, env = process.env } = {}) {
  const candidates = [runtime, env?.DSH_NODE_EXECUTABLE, env?.DSH_EXE].filter(
    (entry) => typeof entry === "string" && entry !== "",
  );
  return candidates.find((entry) => exists(entry)) ?? null;
}

export function runCommand(spec, options, extraEnv = {}) {
  const command = spec.command ?? "node";
  const args = Array.isArray(spec.args) ? spec.args : [];
  // "node" — or the binary this plugin itself runs inside, which is Electron in
  // the desktop app — means "run this with the host's JS runtime". The Electron
  // binary only behaves like node once ELECTRON_RUN_AS_NODE is set, so both
  // spellings have to take the same branch.
  const useNode = command === "node" || command === process.execPath;
  // The binary this plugin runs inside can be gone — a reinstalled app leaves
  // `process.execPath` pointing at a file that no longer exists — so resolve it
  // once and say so, instead of spawning a path that cannot exist.
  const runtime = useNode ? hostRuntime() : command;
  const ackArgs =
    useNode && (spec.args ?? []).includes("ack")
      ? [...args, ...(extraEnv.INBOX_BRIDGE_DONE === "1" ? ["--done"] : [])]
      : args;
  return new Promise((resolve, reject) => {
    if (useNode && runtime === null) {
      reject(commandFailure({ code: "ENOENT", message: `no JS runtime at ${process.execPath}` }, {}, options));
      return;
    }
    try {
      execFile(
        runtime,
        ackArgs,
        {
          cwd: options.cwd,
          env: {
            ...process.env,
            ...(useNode ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
            ...(options.repos?.length > 0
              ? { INBOX_REPO: options.repos.join(",") }
              : options.repo
                ? { INBOX_REPO: options.repo }
                : {}),
            ...identityEnv(options.identity),
          // The poller's fetch has its own budget inside the command we spawn.
          // Give it ours minus a margin, so a slow fetch says "the poll did not
          // finish inside Ns" instead of the outer kill, which says nothing.
          ...(options.pollBudgetMs > 0 ? { INBOX_POLL_TIMEOUT_MS: String(options.pollBudgetMs) } : {}),
            ...(options.clear && options.clear !== "off" ? { INBOX_CLEAR: options.clear } : {}),
            // The root this instance chose, so the poller writes the same place
            // the queue is read from instead of guessing one of its own.
            ...(options.stateRoot ? { INBOX_STATE_ROOT: options.stateRoot } : {}),
            ...extraEnv,
          },
          timeout: options.timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(commandFailure(error, { stdout, stderr }, options));
            return;
          }
          resolve(stdout);
        },
      );
    } catch (error) {
      // A host that wraps `child_process` can throw before the callback runs;
      // that spawn still failed, so it leaves through the same door.
      reject(commandFailure(error, {}, options));
    }
  });
}

/**
 * The one line worth paying for when the source cannot be read: the agent knows
 * the plugin is blind, so it does not mistake silence for "nothing happened".
 */
/**
 * What a session is told when a poll could not read anything.
 *
 * The reason is the source's own words — `gh is not authenticated`, `no
 * repository: pass --repo or add a git remote` — which a fresh install cannot
 * act on. The advice is the part that turns a status line into the next step,
 * and only reasons we recognise get one: inventing advice for an unknown
 * failure would be guessing.
 */
const OFFLINE_ADVICE = [
  [
    /gh is not authenticated|bad credentials|http 40[13]/iu,
    "本机的 gh 还没登录：在终端跑一次 `gh auth login`，插件下一轮会自己恢复。",
  ],
  [
    /no repository/iu,
    "还没有接管任何仓库：面板里粘贴一个仓库链接，或在一个 git 仓库的目录里开会话。",
  ],
];

export function formatOfflineNotice(options, reason) {
  const where = options.repo ? `仓库 ${options.repo}` : "工作区";
  const advice = (OFFLINE_ADVICE.find(([pattern]) => pattern.test(String(reason ?? ""))) ?? [])[1];
  return `${NOTICE_NAME} 暂时读不到 ${where}（${reason}）——这段时间的事它看不到。${advice ? `${advice}\n` : ""}先做手头的事，需要我处理时告诉我。`;
}

/**
 * Drop events this process already delivered, so a missing or failing ack cannot
 * turn into a notification loop. `seen` is pruned to the resurface window: an
 * entry only matters while the event it suppresses could still resurface.
 */
export function filterUndelivered(events, seen, now, resurfaceMs) {
  for (const [key, at] of seen) {
    if (now - at >= resurfaceMs) seen.delete(key);
  }
  const kept = events.filter((event) => {
    const at = seen.get(event.key);
    return !(at !== undefined && now - at < resurfaceMs);
  });
  return { events: kept, suppressed: events.length - kept.length };
}

export function pollLabel(ms) {
  const value = Number.isFinite(ms) ? ms : DEFAULTS.intervalMs;
  // Round numbers of minutes read best ("15 分钟"); anything else is stated in
  // seconds, because 90 000 ms is not "2 分钟" — it is 90 秒, and rounding it up
  // makes the notice promise a wait longer than it will be.
  if (value >= 60_000 && value % 60_000 === 0) return `${Math.round(value / 60_000)} 分钟`;
  return `${Math.max(1, Math.round(value / 1_000))} 秒`;
}

/**
 * The notice is the fact, and nothing else. Everything about how the plugin
 * works — the poll cadence, the wakeup gates, the ack protocol, which credential
 * read the source — is mechanism: it costs context on every delivery and tells
 * the agent nothing it can act on. What it needs is: who is asking, what happened,
 * where to look.
 */
export function formatEvents(events, options = DEFAULTS) {
  const maxEvents = options.maxEvents ?? 6;
  const woken = options.woken === true;
  const lines = events.slice(0, maxEvents).map((event) => `- ${describeEvent(event)}`);
  if (events.length > maxEvents) {
    lines.push(`- 还有 ${events.length - maxEvents} 条：\`node "${CLI}" list\``);
  }
  // Confirm only adds a nudge line to the notice; whether a turn opens is a
  // separate decision made by delivery/wake gates. Report, likewise, only
  // controls the nudge — never the delivery or the wake.
  const head = woken
    ? `${NOTICE_NAME} ${events.length} 条 · 插件为这一轮开了个回合`
    : `${NOTICE_NAME} ${events.length} 条 · 后台派发，不是用户提问`;
  // Autonomy only colours the notice, never the delivery or the wake: those
  // belong to delivery/wakeOn. "confirm" asks the agent to finish what it is
  // doing and report the collected facts together, waiting for the user's
  // call. The default "act" adds nothing.
  const ask =
    options.autonomy === "confirm"
      ? "\n先做完手头的事，再把这条消息和其它待办一起汇报给我，等我反馈。"
      : "";
  return [head, ...lines, ask].filter((line) => line !== "").join("\n");
}

const NOTICE_NAME = "【告知】";

/**
 * What a key says about the fact, without asking the collector again. Keys name
 * the source noun (`run`, `pr`, `comment`); the notice should name the request,
 * so the two vocabularies are mapped here instead of leaking into the text.
 */
const KEY_KINDS = {
  run: "ci",
  pr: "pr",
  issue: "issue",
  comment: "comment",
  review: "review",
  dependabot: "security",
  "code-scanning": "security",
  schedule: "ci",
};

function keyParts(event = {}) {
  const key = String(event.key ?? "");
  const { repo: named, inner } = splitKey(key);
  const repo = named ?? event.repo ?? "";
  const match = /^([a-z-]+):(\d+)/u.exec(inner);
  const noun = match ? match[1] : "";
  let kind = KEY_KINDS[noun] ?? (event.kind ?? noun);
  // A review comment hangs off a pull request: `pr:<n>:review:<id>`.
  if (/:review:/u.test(inner)) kind = "review";
  if (kind === "ci" && /:recovered\b/u.test(inner)) kind = "recovered";
  return { repo, kind, noun, number: match ? match[2] : null, inner };
}

/** The request in the agent's terms: what is being asked of it, in three words. */
function askOf(event = {}) {
  const parts = keyParts(event);
  const kind = parts.kind || event.kind || "";
  const role = event.role ?? "any";
  const key = String(event.key ?? "");
  if (kind === "recovered") return event.scheduled ? "定时任务恢复" : "CI 恢复";
  if (kind === "ci") return event.scheduled ? "定时任务失败" : "CI 失败";
  if (kind === "security") return event.label ?? "安全告警";
  if (kind === "review") return "你的 PR 有新评审";
  if (kind === "comment") return role === "mention" ? "有人 @ 你" : "有人回复";
  if (kind === "issue") {
    if (role === "assignee") return "指派给你的 issue";
    if (role === "incoming") return "仓库里来了新 issue";
    if (role === "author" || /mine/u.test(key)) return "你的 issue 有动静";
    return "有 issue 有动静";
  }
  if (kind === "pr" || /pull_request/u.test(String(event.label ?? ""))) {
    if (/mine/u.test(key)) {
      if (/closedm|mergedm|c\d+/u.test(key)) return "你的 PR 有回音";
      return "你的 PR 没动静";
    }
    if (role === "reviewer") return "请你评审";
    if (role === "incoming") return "仓库里来了新 PR";
    if (/merge:DIRTY/u.test(key)) return "你的 PR 有冲突";
    if (/merge:BEHIND/u.test(key)) return "你的 PR 落后了";
    return "你的 PR 检查失败";
  }
  return event.label ?? "告知";
}

function describeEvent(event) {
  const parts = keyParts(event);
  // Only a pull request or an issue has a number a reader can look up; the number
  // in a comment or advisory key is an internal id and would read as a fake link.
  const showsNumber = parts.noun === "pr" || parts.noun === "issue";
  const where = parts.repo ? `${parts.repo}${showsNumber && parts.number ? `#${parts.number}` : ""}` : "";
  // `ref` is only useful when it says something the title does not: a file and a
  // line in a review comment. The run id of a CI failure is already in the URL.
  const ref = event.ref && parts.kind === "review" ? `${event.ref} ` : "";
  const title = String(event.title ?? "").trim();
  const url = event.url ? ` ${event.url}` : "";
  return `[${askOf(event)}] ${where ? `${where} ` : ""}${ref}${title}${url}`;
}

/**
 * What the page shows: what this instance watches, as whom, how it delivers,
 * and the queue as it stands. Statuses come from the queue file (the CLI's
 * record of truth); titles and links come from what this turn actually saw.
 */
export function buildUiPayload({
  options,
  queue = {},
  source = null,
  recent = new Map(),
  now = Date.now(),
  session = null,
  polled = null,
}) {
  const configured = options.repos?.length > 0 ? options.repos : options.repo ? [options.repo] : [];
  // A session sees exactly what a poll would deliver to it: the repositories it
  // watches and its own roles. Without a session (or without a repository) the
  // payload describes the whole instance, and says so.
  const scoped = session !== null;
  const repos = scoped
    ? (session.repos ?? (session.repo ? [session.repo] : []))
    : configured;
  const watchedRepos = new Set(repos.map((entry) => String(entry).toLowerCase()));
  const roles = scoped ? (session.roles?.length > 0 ? session.roles : []) : [];
  const inScope = (event) => {
    if (!scoped) return true;
    if (watchedRepos.size === 0) return false;
    if (!watchedRepos.has(String(event.repo ?? "").toLowerCase())) return false;
    if (roles.length === 0) return true;
    const role = event.role ?? "any";
    return role === "any" || roles.includes(role);
  };
  const counts = { pending: 0, delivered: 0, done: 0 };
  const every = Object.entries(queue).map(([key, entry]) => ({
    key,
    repo: repoOfKey(key),
    status: entry?.status ?? "unknown",
    at: entry?.at ?? null,
    ...(recent?.get?.(key) ?? {}),
  }));
  // One item produces a fact every time it changes — a reply, then a close — and
  // each fact carries its own key. The panel lists items, not snapshots, so only
  // the newest fact for an item survives. Otherwise one issue shows up twice with
  // the same title and the count lies about how much is waiting.
  const newestPerItem = (list) => {
    const seen = new Set();
    const kept = [];
    const order = [...list].sort((left, right) =>
      String(right.at ?? "").localeCompare(String(left.at ?? "")),
    );
    for (const event of order) {
      const identity = itemIdentity(event.key);
      if (seen.has(identity)) continue;
      seen.add(identity);
      kept.push(event);
    }
    return kept;
  };
  const rows = newestPerItem(every.filter(inScope));
  for (const event of rows) {
    if (event.status in counts) counts[event.status] += 1;
  }
  const events = rows.filter((event) => event.status !== "done").slice(0, 20);
  // What waits in repositories this session does not watch belongs to somebody
  // else's list: a number here, not a row. A session with no takeover at all sees
  // an empty list and this count, never another session's queue.
  const elsewhere = newestPerItem(every.filter((event) => !inScope(event) && event.status === "pending")).length;
  const identity = options.identity ?? DEFAULTS.identity;
  return {
    at: new Date(now).toISOString(),
    label: options.label ?? DEFAULTS.label,
    scope: scoped ? (repos.length > 0 ? "session" : "unbound") : "instance",
    session: scoped
      ? { id: session.id ?? null, repo: session.repo ?? null, repos, roles }
      : null,
    repos,
    // What this instance polls at all — the union of session subscriptions — so a
    // session can tell "nothing for me" from "nobody watches my repository".
    watched: polled ?? configured,
    identity: {
      kind: identity.kind,
      login: identity.login,
      hasToken: Boolean(identity.token || identity.tokenEnv),
    },
    delivery: options.delivery ?? DEFAULTS.delivery,
    clear: options.clear ?? DEFAULTS.clear,
    intervalMs: options.intervalMs ?? DEFAULTS.intervalMs,
    wake: {
      on: options.wakeOn ?? [],
      idleMs: options.wakeAfterIdleMs ?? DEFAULTS.wakeAfterIdleMs,
      perHour: options.wakesPerHour ?? DEFAULTS.wakesPerHour,
    },
    queue: counts,
    // Pending facts in repositories nobody here watches: the page offers them as
    // one line, so a session can see that something waits without reading rows
    // that are not its business.
    elsewhere,
    events: events.slice(0, 20),
    polls: repos.map((repo) => ({ repo, ...(source?.repos?.[repo]?.lastPoll ?? {}) })),
  };
}

export function buildMessage(count, text, label = "GitHub 收件箱") {
  const summary = count > 0 ? `${label}有 ${count} 条新事件` : `${label}需要你注意`;
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "inbox-bridge", form: "notice", summary },
  };
}

function describe(error) {
  const message = error instanceof Error ? (error.message ?? "") : String(error ?? "");
  // A child that died without a message (a rejected socket, a DOM error) leaves
  // `Uncaught` behind, which says nothing. Its own last words are better.
  if (message && message !== "Uncaught" && message !== "undefined") return message;
  const spoken = String(error?.stderr ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("at ") && !line.startsWith("Node.js"));
  const printed = String(error?.stdout ?? "").trim().split(/\r?\n/u).pop()?.trim() ?? "";
  return spoken[0] ?? printed ?? message ?? "no answer";
}
