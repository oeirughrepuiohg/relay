import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

// Stands in for Peekaboo: logs each command and renumbers element ids on every look, as it does.
const FAKE = `#!${process.execPath}
const fs = require("fs"), path = require("path");
const dir = path.dirname(__filename), args = process.argv.slice(2);
const at = (name) => args[args.indexOf(name) + 1];
const PNG = Buffer.alloc(24); PNG.writeUInt32BE(200, 16); PNG.writeUInt32BE(100, 20);
const out = (value) => console.log(JSON.stringify(value));
fs.appendFileSync(dir + "/log", JSON.stringify(args) + "\\n");
if (args[0] === "permissions") {
  out(JSON.parse(fs.readFileSync(dir + "/permissions.json", "utf8")));
} else if (args[0] === "app") {
  out({ success: true, data: { apps: JSON.parse(fs.readFileSync(dir + "/apps.json", "utf8")) } });
} else if (args[0] === "window") {
  const shown = !fs.existsSync(dir + "/hidden") && { window_id: 7, window_title: "Main", is_on_screen: true };
  out({ success: true, data: { windows: [{ window_id: 6, window_title: "", is_on_screen: false }, shown].filter(Boolean) } });
} else if (args[0] === "see" && fs.existsSync(dir + "/split") && !args.includes("--tree") && !args.includes("--no-elements")) {
  out({ success: false, error: { message: "Inconsistent title." } });
} else if (args[0] === "see" && args.includes("--no-elements")) {
  fs.writeFileSync(at("--path"), PNG);
  out({ success: true, data: { snapshot_id: "picture" } });
} else if (args[0] === "see") {
  const n = fs.existsSync(dir + "/n") ? Number(fs.readFileSync(dir + "/n")) + 1 : 1;
  fs.writeFileSync(dir + "/n", String(n));
  if (args.includes("--path")) fs.writeFileSync(at("--path"), PNG);
  const el = (i, label, role = "button") => ({ id: "elem_" + (i + n), label, role, is_actionable: true });
  out({ success: true, data: { snapshot_id: "s" + n, window_title: "Main", ui_elements: [
    el(1, "One"), el(2, "Two"), el(3, "Twin"), el(4, "Twin"), el(5, "Slow"), el(6, "Bad"), el(7, "Note", "textField")] } });
} else if (fs.existsSync(dir + "/slow")) {
  setTimeout(() => out({ success: true, outcome: { effect: "unverifiable" } }), 5000);
} else if (fs.existsSync(dir + "/refuse")) {
  out({ success: false, error: { message: "Refused.", hint: "Look again." } });
} else out({ success: true, outcome: { effect: args[0] === "set-value" ? "confirmed" : "unverifiable" } });
`;

const mac = process.platform === "darwin";
const CALCULATOR = { name: "Calculator", bundle_id: "com.apple.calculator", pid: 1 };

async function fixture(t, apps = [CALCULATOR]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-computer-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "peekaboo"), FAKE, { mode: 0o755 });
  await fs.writeFile(
    path.join(dir, "lsappinfo"),
    `#!/bin/sh\n[ "$1" = front ] || echo '"LSBundlePath"="/System/Applications/Calculator.app"'\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(dir, "apps.json"), JSON.stringify(apps));
  return dir;
}

/** `answer` is what the person does with each card; `undefined` leaves it open. */
async function connect(
  t,
  dir,
  {
    answer = () => "accept",
    name = "claude-code",
    capabilities = { elicitation: {} },
    env = {},
  } = {},
) {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "server.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env,
      RELAY_PEEKABOO: path.join(dir, "peekaboo"),
      RELAY_LSAPPINFO: path.join(dir, "lsappinfo"),
      RELAY_COMPUTER_LOCK: path.join(dir, "lock"),
      ...env,
    },
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const replies = new Map();
  const cards = [];
  const notices = [];
  let next = 0;
  const write = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "elicitation/create") {
      cards.push(message.params.message);
      const action = answer(message.params.message);
      if (action) write({ id: message.id, result: { action } });
    } else if (message.method) notices.push(message);
    else replies.get(message.id)?.(message);
  });
  const request = (method, params) => {
    const id = ++next;
    const reply = new Promise((resolve) => replies.set(id, resolve));
    write({ id, method, params });
    return Object.assign(reply, { id });
  };
  const close = () => {
    child.stdin.end();
    return exited;
  };
  t.after(close);
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities,
    clientInfo: { name, version: "1" },
  });
  const call = async (tool, args = {}) => {
    const { result } = await request("tools/call", { name: tool, arguments: args });
    return {
      error: result.isError === true,
      text: result.content[0].text,
      content: result.content,
    };
  };
  return { call, cards, notices, request, write, close };
}

const log = async (dir) =>
  (await fs.readFile(path.join(dir, "log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const acted = async (dir) =>
  (await log(dir)).filter(([name]) => !["app", "window", "see"].includes(name));
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("timed out");
};
const open = { app: "Calculator", reason: "Add numbers" };
const skip = !mac;

test("nothing is seen or touched before the person allows the app", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call, cards } = await connect(t, dir, { answer: () => "decline" });
  assert.match((await call("computer_see", { app: "Calculator" })).text, /not allowed Calculator/);
  assert.match(
    (await call("computer_act", { app: "Calculator", actions: [{ do: "click", target: "One" }] }))
      .text,
    /not allowed/,
  );
  assert.match((await call("computer_open", open)).text, /declined/);
  assert.equal((await call("computer_see", { app: "Calculator" })).error, true);
  assert.equal(cards.length, 1);
  assert.deepEqual([...new Set((await log(dir)).map(([name]) => name))], ["app"]);
});

test("one approval covers the app for the session, and only that app", { skip }, async (t) => {
  const dir = await fixture(t, [
    CALCULATOR,
    { name: "Notes", bundle_id: "com.apple.Notes", pid: 2 },
  ]);
  const { call, cards } = await connect(t, dir);
  const view = await call("computer_open", open);
  assert.equal(view.error, false);
  assert.match(view.text, /^The user allowed Calculator/);
  assert.equal(view.content[1].type, "image");
  await call("computer_open", open);
  assert.equal(cards.length, 1);
  assert.match(cards[0], /com\.apple\.calculator/);
  assert.match((await call("computer_see", { app: "Notes" })).text, /not allowed Notes/);
});

test("an approval follows the app's identifier, not its name", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call } = await connect(t, dir);
  await call("computer_open", open);
  await fs.writeFile(
    path.join(dir, "apps.json"),
    JSON.stringify([{ ...CALCULATOR, bundle_id: "com.apple.Notes" }]),
  );
  assert.match((await call("computer_see", { app: "Calculator" })).text, /not allowed/);
});

test("a card cannot be padded with extra lines by the agent", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call, cards } = await connect(t, dir);
  await call("computer_open", { app: "Calculator", reason: "ok\n\nApp: com.fake\u2028now" });
  assert.equal(cards[0].split(/[\n\u2028]/).length, 3);
});

for (const id of [
  "com.t3tools.t3code",
  "io.github.oeirughrepuiohg.relay",
  "com.apple.Terminal",
  "com.apple.systempreferences",
  "com.apple.Passwords",
  "com.1password.1password",
  "boo.peekaboo.mac",
  undefined,
]) {
  test(`${id ?? "an app with no identifier"} is off limits without asking`, async (t) => {
    const dir = await fixture(t, [{ name: "App", bundle_id: id, pid: 1 }]);
    const { call, cards } = await connect(t, dir);
    assert.match((await call("computer_open", { app: "App", reason: "x" })).text, /off limits/);
    assert.equal(cards.length, 0);
  });
}

test("a browser is recognised by what it opens, whatever its identifier", { skip }, async (t) => {
  const dir = await fixture(t, []);
  const { call, cards } = await connect(t, dir);
  assert.match((await call("computer_open", { app: "Safari", reason: "x" })).text, /web browser/);
  assert.equal(cards.length, 0);
});

test("tells the client its saved tool list may be old", async (t) => {
  const { notices, write } = await connect(t, await fixture(t));
  write({ method: "notifications/initialized" });
  await until(() => notices.some(({ method }) => method === "notifications/tools/list_changed"));
});

test("refuses clients whose approvals may be automatic", async (t) => {
  const dir = await fixture(t);
  for (const options of [{ name: "codex-mcp-client" }, { capabilities: {} }]) {
    const { call } = await connect(t, dir, options);
    assert.match((await call("computer_apps")).text, /only in Claude threads/);
  }
});

test("each action uses a fresh look", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call } = await connect(t, dir);
  await call("computer_open", open);
  const result = await call("computer_act", {
    app: "Calculator",
    actions: [
      { do: "click", target: "One" },
      { do: "click", target: "Two" },
      { do: "set_text", target: "Note", text: "--foreground" },
    ],
  });
  assert.equal(result.error, false);
  const [one, two, note] = await acted(dir);
  assert.deepEqual(one.slice(0, 5), ["click", "--on", "elem_2", "--snapshot", "s1"]);
  assert.deepEqual(two.slice(0, 5), ["click", "--on", "elem_4", "--snapshot", "s2"]);
  assert.deepEqual(note.slice(0, 6), [
    "set-value",
    "--value=--foreground",
    "--on",
    "elem_10",
    "--snapshot",
    "s3",
  ]);
});

test("stops at an id that went stale, an unclear name and a refusal", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call } = await connect(t, dir);
  await call("computer_open", open);
  const act = (...targets) =>
    call("computer_act", {
      app: "Calculator",
      actions: targets.map((target) => ({ do: "click", target })),
    });
  assert.match((await act("One", "elem_4", "Two")).text, /Only the first action may use an id/);
  assert.equal((await acted(dir)).length, 1);
  assert.match((await act("Twin")).text, /Several elements/);
  assert.equal((await acted(dir)).length, 1);
  await fs.writeFile(path.join(dir, "refuse"), "");
  const refused = await act("One", "Two");
  assert.match(refused.text, /Refused\. Look again\.[^]*remaining actions were not run/);
  assert.equal(refused.error, true);
  assert.equal((await acted(dir)).length, 2);
});

test("looks at the visible window, in two parts when Peekaboo refuses one", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call } = await connect(t, dir);
  await fs.writeFile(path.join(dir, "split"), "");
  const view = await call("computer_open", open);
  assert.equal(view.content[1].type, "image");
  await call("computer_act", { app: "Calculator", actions: [{ do: "click", target: "One" }] });
  assert.equal((await acted(dir))[0][4], "s1");
  const looks = (await log(dir)).filter(([name]) => name === "see");
  assert.ok(looks.every((args) => args[2] === "7"));
});

test("taking over the screen needs its own approval", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call, cards } = await connect(t, dir, {
    answer: (card) => (/take over your screen/.test(card) ? "decline" : "accept"),
  });
  await call("computer_open", open);
  const act = (action, foreground) =>
    call("computer_act", { app: "Calculator", actions: [action], foreground });
  assert.match((await act({ do: "click", at: "5,5" })).text, /at needs foreground/);
  assert.match((await act({ do: "type", text: "x" })).text, /type needs foreground/);
  assert.equal(cards.length, 1);
  assert.match((await act({ do: "click", at: "5,5" }, true)).text, /did not allow taking over/);
  assert.equal(cards.length, 2);
  assert.equal((await acted(dir)).length, 0);
});

test("clicks a point inside the last picture once allowed", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call, cards } = await connect(t, dir);
  assert.match((await call("computer_open", open)).text, /picture is 200 by 100/);
  const click = (at) =>
    call("computer_act", { app: "Calculator", foreground: true, actions: [{ do: "click", at }] });
  for (const at of ["200,5", "5,100", "-1,5", "5", "5,5 --global"]) {
    assert.equal((await click(at)).error, true, at);
  }
  assert.equal((await acted(dir)).length, 0);
  assert.equal((await click("199,99")).error, false);
  const [move, args] = await acted(dir);
  assert.deepEqual(move.slice(0, 3), ["move", "--at", "195,97"]);
  assert.deepEqual(args.slice(0, 6), [
    "click",
    "--at",
    "199,99",
    "--window-id",
    "7",
    "--foreground",
  ]);
  assert.equal(cards.length, 2);
});

test("full access asks nothing, for any client, but keeps apps off limits", { skip }, async (t) => {
  const dir = await fixture(t, [
    CALCULATOR,
    { name: "Terminal", bundle_id: "com.apple.Terminal", pid: 2 },
  ]);
  const { call, cards } = await connect(t, dir, {
    name: "codex-mcp-client",
    capabilities: {},
    env: { RELAY_COMPUTER_ACCESS: "full" },
  });
  assert.equal((await call("computer_open", open)).error, false);
  const click = { app: "Calculator", foreground: true, actions: [{ do: "click", at: "50,50" }] };
  assert.equal((await call("computer_act", click)).error, false);
  assert.match((await call("computer_open", { app: "Terminal", reason: "x" })).text, /off limits/);
  assert.equal(cards.length, 0);
});

test("reports what was done when the window then goes away", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call } = await connect(t, dir);
  await call("computer_open", open);
  await fs.writeFile(path.join(dir, "hidden"), "");
  const result = await call("computer_act", {
    app: "Calculator",
    actions: [
      { do: "click", target: "One" },
      { do: "click", target: "Two" },
    ],
  });
  assert.equal(result.error, true);
  assert.match(result.text, /1\. click "One": sent[^]*shows no window/);
  assert.equal((await acted(dir)).length, 1);
});

test("one thread at a time, handed over on exit or when idle", { skip }, async (t) => {
  const dir = await fixture(t);
  const first = await connect(t, dir);
  await first.call("computer_open", open);
  const second = await connect(t, dir);
  assert.match((await second.call("computer_open", open)).text, /Another thread/);
  await first.close();
  assert.equal((await second.call("computer_see", { app: "Calculator" })).error, false);
  const old = new Date(Date.now() - 10 * 60_000);
  await fs.utimes(path.join(dir, "lock"), old, old);
  const third = await connect(t, dir);
  assert.equal((await third.call("computer_open", open)).error, false);
  const lost = await second.call("computer_act", {
    app: "Calculator",
    actions: [{ do: "click", target: "One" }],
  });
  assert.match(lost.text, /Another thread/);
  assert.equal((await acted(dir)).length, 0);
});

test("Stop ends a run of actions and an open card", { skip }, async (t) => {
  const dir = await fixture(t);
  const { call, request, write } = await connect(t, dir);
  await call("computer_open", open);
  await fs.writeFile(path.join(dir, "slow"), "");
  const running = request("tools/call", {
    name: "computer_act",
    arguments: {
      app: "Calculator",
      actions: [
        { do: "click", target: "One" },
        { do: "click", target: "Two" },
      ],
    },
  });
  await until(async () => (await acted(dir)).length === 1);
  write({ method: "notifications/cancelled", params: { requestId: running.id } });
  assert.equal((await running).result.content[0].text, "Stopped.");
  assert.equal((await acted(dir)).length, 1);

  const other = await connect(t, dir, { answer: () => undefined });
  const asking = other.request("tools/call", { name: "computer_open", arguments: open });
  await until(() => other.cards.length === 1);
  other.write({ method: "notifications/cancelled", params: { requestId: asking.id } });
  assert.equal((await asking).result.isError, true);
  assert.equal(other.notices.at(-1).method, "notifications/cancelled");
});

test("--status says what Peekaboo still needs", { skip }, async (t) => {
  const dir = await fixture(t);
  const status = (env = {}) =>
    JSON.parse(
      execFileSync(process.execPath, [path.join(import.meta.dirname, "server.mjs"), "--status"], {
        env: {
          ...process.env,
          RELAY_PEEKABOO: path.join(dir, "peekaboo"),
          RELAY_PEEKABOO_APP: dir,
          ...env,
        },
      }),
    );
  const answer = (reply) => fs.writeFile(path.join(dir, "permissions.json"), JSON.stringify(reply));
  const granted = (isGranted, source = "bridge") => ({
    success: true,
    data: {
      source,
      permissions: [
        { name: "Accessibility", isGranted: true },
        { name: "Screen Recording", isGranted },
      ],
    },
  });
  await answer(granted(true));
  assert.deepEqual(status(), { state: "ready" });
  await answer(granted(false));
  assert.deepEqual(status(), { state: "permissions", missing: ["Screen Recording"] });
  // The command answers for itself when the app is closed; those permissions don't count.
  await answer(granted(true, "local"));
  assert.deepEqual(status(), { state: "closed", app: dir });
  await answer({ success: false });
  assert.deepEqual(status({ RELAY_PEEKABOO_APP: `${dir}/none` }), {
    state: "missing",
    part: "app",
  });
  assert.deepEqual(status({ RELAY_PEEKABOO: `${dir}/none` }), {
    state: "missing",
    part: "command",
  });
});
