/**
 * Client render smoke test.
 *
 * `node --check` is the only check this file had, and it cannot see a name that
 * is out of scope: 3.3.0 shipped a panel that threw `busy is not defined` on its
 * first render, and the only evidence was the host's own log — after release.
 * So the bundle is loaded exactly as the host loads it
 * (`window.__ModuleLoader__.load({...})`), with a stand-in for React, and the
 * bar is rendered with a status that still has work in it: the panel is opened,
 * every function component is called once, and a missing binding throws.
 *
 * It is a smoke test, not a renderer: the tree is walked, not painted, and hooks
 * are stubbed with a slot per component. What it proves is that the module
 * registers, applies, and can draw with real data; what it cannot prove is
 * anything about pixels.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./client.js", import.meta.url), "utf8");

function statusWithWorkLeft(overrides = {}) {
  return {
    label: "收件箱",
    scope: "session",
    session: { id: "s1", repo: "owner/name", repos: ["owner/name"], roles: [] },
    repos: ["owner/name"],
    watched: ["owner/name"],
    identity: { kind: "user", login: "me", hasToken: false },
    delivery: "quiet",
    clear: "repo",
    intervalMs: 60_000,
    wake: { on: [], idleMs: 900_000, perHour: 2 },
    queue: { pending: 1, delivered: 0, done: 176 },
    elsewhere: 2,
    events: [
      {
        key: "owner/name#run:1",
        title: "CI 失败",
        url: "https://github.com/owner/name/actions/runs/1",
        repo: "owner/name",
        kind: "CI",
        role: "author",
        at: new Date("2026-11-28T08:00:00Z").toISOString(),
      },
    ],
    polls: [{ repo: "owner/name", at: new Date("2026-11-28T08:55:00Z").toISOString(), as: "me", events: 1 }],
    sessionId: "s1",
    token: "ui-token",
    overlay: [],
    update: { behind: true, latest: "9.9.9", current: "1.0.0" },
    storage: { root: "C:/Users/x/.dsh", from: "DSH_HOME", ok: true, reason: null },
    markRead: { blocked: false, reason: null },
    setup: [
      { id: "gh", ok: true, detail: "gh version 2.103.3", command: null },
      { id: "login", ok: true, detail: "me", command: null },
      { id: "scope", ok: false, detail: "repo", command: "gh auth refresh -h github.com -s notifications" },
      { id: "repository", ok: false, detail: null, command: null },
    ],
    setupFix: null,
    at: new Date("2026-11-28T09:00:00Z").toISOString(),
    ...overrides,
  };
}

function harness(status = statusWithWorkLeft()) {
  const slots = new Map();
  let current = "";
  let cursor = 0;

  const React = {
    version: "18.3.1",
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.flat(Infinity).filter((child) => child != null) },
    }),
    useState: (init) => {
      // The panel only exists while it is open: seed the bar's hover flag so the
      // interesting half of the tree is walked at all.
      if (current === "InboxBar" && init === false && !slots.has("InboxBar#hover")) {
        slots.set("InboxBar#hover", true);
        cursor += 1;
        return [true, () => {}];
      }
      if (slots.has(`${current}#hover`)) {
        cursor += 1;
        return [slots.get(`${current}#hover`), () => {}];
      }
      // The bar keeps the whole picture in one state slot: hand it the picture
      // rather than pretending to fetch one.
      if (init && typeof init === "object" && "status" in init && "missing" in init) {
        const key = `${current}#seed`;
        if (!slots.has(key)) slots.set(key, { status, missing: false });
        cursor += 2;
        return [slots.get(key), () => {}];
      }
      const key = `${current}#${cursor++}`;
      if (!slots.has(key)) slots.set(key, typeof init === "function" ? init() : init);
      return [
        slots.get(key),
        (update) => slots.set(key, typeof update === "function" ? update(slots.get(key)) : update),
      ];
    },
    useRef: (init) => {
      const key = `${current}#${cursor++}`;
      if (!slots.has(key)) slots.set(key, { current: init });
      return slots.get(key);
    },
    useEffect: () => {
      cursor += 1;
    },
    useLayoutEffect: () => {
      cursor += 1;
    },
    useMemo: (fn) => {
      cursor += 1;
      return fn();
    },
    useCallback: (fn) => {
      cursor += 1;
      return fn;
    },
    Component: class {
      constructor(props) {
        this.props = props;
      }
      setState(next) {
        this.state = { ...this.state, ...next };
      }
    },
  };
  React.Component.prototype.isReactComponent = {};

  const reactDom = { createPortal: (child) => child };
  const requireStub = (name) => {
    if (name === "react") return React;
    if (name === "react-dom") return reactDom;
    throw new Error(`client.js required an unexpected module: ${name}`);
  };
  const fetchStub = () => Promise.resolve({ ok: true, json: async () => status });

  const loaded = [];
  const window = { __ModuleLoader__: { load: (definition) => loaded.push(definition) } };
  new Function("window", "fetch", source)(window, fetchStub);
  assert.equal(loaded.length, 1, "the bundle did not register with the host loader");

  const api = loaded[0].factory(requireStub);
  const applier = typeof api === "function" ? api : api?.apply;
  assert.equal(typeof applier, "function", "the bundle did not expose apply");

  const registered = [];
  const ctx = {
    slots: {
      register: (meta, factory) => {
        registered.push({ meta, factory });
        return factory;
      },
      inject: (_name, factory) => factory(),
    },
    effect: (fn) => fn(),
    on: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    webServer: { register: () => {} },
    connection: {},
  };
  applier(ctx);

  const visited = [];
  const strings = [];
  const nodes = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === "boolean") return;
    if (typeof node === "string" || typeof node === "number") {
      strings.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    const { type, props } = node;
    if (typeof type === "string") nodes.push(node);
    if (typeof type === "function") {
      visited.push(type.name || "anonymous");
      const previous = current;
      current = type.name || "anonymous";
      cursor = 0;
      let output;
      if (type.prototype?.isReactComponent) {
        const instance = new type(props);
        instance.state = instance.state ?? {};
        output = instance.render?.();
      } else {
        output = type(props);
      }
      current = previous;
      walk(output);
      return;
    }
    walk(props.children);
  };

  return { registered, walk, visited, strings, nodes };
}

test("the client bundle loads, registers both slots, and draws the panel", () => {
  const { registered, walk, visited } = harness();
  assert.deepEqual(
    registered.map((entry) => entry.meta?.id ?? entry.meta?.name),
    ["inbox-bridge-status", "inbox-bridge-toolbar"],
  );
  for (const entry of registered) walk(entry.factory({ sessionId: "s1", compact: false }));
  // The interesting half has to have been reached: a panel that threw would never
  // call these, and "nothing threw" alone would not say that either.
  assert.ok(visited.includes("InboxBar"), `InboxBar was never rendered: ${visited.join(", ")}`);
  assert.ok(visited.includes("SetupList"), `the setup checklist was never reached: ${visited.join(", ")}`);
  assert.ok(visited.includes("Controls"), `the controls were never reached: ${visited.join(", ")}`);
});

test("a device code fetched by the Host is still on screen when the panel reopens", () => {
  // The panel closes when focus moves to the browser. The code is a fact the
  // Host already knows; remounting the checklist must read it back from status,
  // not start from an empty local state and leave the user with no code.
  const status = statusWithWorkLeft({
    setupFix: {
      at: new Date("2026-11-28T09:01:00Z").toISOString(),
      ok: true,
      code: "94CD-B4B5",
      url: "https://github.com/login/device",
      reason: null,
      pending: true,
    },
  });
  const { registered, walk, strings, nodes } = harness(status);
  for (const entry of registered) walk(entry.factory({ sessionId: "s1", compact: false }));
  assert.ok(
    strings.some((line) => line.includes("94CD-B4B5")),
    `the device code was not restored: ${strings.join(" | ")}`,
  );
  assert.ok(
    strings.some(
      (line) => line.includes("已发出…") || line.includes("asked…"),
    ),
    `the pending label was not shown: ${strings.join(" | ")}`,
  );
  const button = nodes.find(
    (node) => node.type === "button" && String(node.props?.title ?? "").includes("gh auth refresh"),
  );
  assert.ok(button, "the scope fix button was not rendered");
  assert.equal(button.props.disabled, true, "a pending flow must not start another one");
});

test("an available update is a button, and its three states each say something", () => {
  const shown = (status) => {
    const { registered, walk, strings, nodes } = harness(status);
    for (const entry of registered) walk(entry.factory({ sessionId: "s1", compact: false }));
    return { nodes, strings };
  };
  // Available: one button whose label names the version, drawn in either locale.
  const idle = shown();
  const update = idle.nodes.find(
    (node) =>
      node.type === "button" &&
      ["更新到 9.9.9", "update to 9.9.9"].some((label) => String(node.props?.children?.[0] ?? "") === label),
  );
  assert.ok(update, `the update button was not rendered: ${idle.strings.join(" | ")}`);
  assert.equal(update.props.disabled, false);

  // Running: no second click, and the version is on screen.
  const running = shown({ updateJob: { state: "running", version: "9.9.9", manager: "pnpm", detail: "…" } });
  assert.equal(
    running.nodes.some((node) => node.type === "button" && String(node.props?.children?.[0] ?? "").startsWith("更新到")),
    false,
    "an install in flight must not offer itself again",
  );
  assert.ok(
    running.strings.some((line) => line.includes("9.9.9") && /安装|installing/u.test(line)),
    `the running state said nothing: ${running.strings.join(" | ")}`,
  );

  // Done: it says the restart is what is left, not that nothing happened.
  const done = shown({ updateJob: { state: "done", version: "9.9.9", manager: "pnpm", detail: "installed" } });
  assert.ok(
    done.strings.some((line) => /重启|restart/iu.test(line)),
    `the done state did not mention the restart: ${done.strings.join(" | ")}`,
  );
});

test("the takeover row offers detection, and every label it draws is a real string", () => {
  const { registered, walk, strings, nodes } = harness();
  for (const entry of registered) walk(entry.factory({ sessionId: "s1", compact: false }));
  // Both locales: the harness inherits whatever language the host reports, and CI
  // runs in en-US while a developer machine usually runs zh. Asserting one spelling
  // would pass here and fail there — the failure says nothing about the product.
  const detect = nodes.find(
    (node) =>
      node.type === "button" &&
      ["检测本地仓库", "detect"].some((label) => String(node.props?.children?.[0] ?? "") === label),
  );
  assert.ok(detect, `the detect button was not rendered: ${strings.join(" | ")}`);
  assert.equal(detect.props.disabled, false, "detection must be available before anything is taken over");
  // A missing text key renders the literal "undefined" into the panel; this is the
  // cheapest way to catch a typo in the new labels.
  assert.equal(
    strings.some((line) => line === "undefined"),
    false,
    `a label lost its text: ${strings.join(" | ")}`,
  );
});
