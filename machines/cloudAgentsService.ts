/**
 * Cloud apps for a computer that runs the T3 Code background service instead of Relay.
 *
 *   node cloudAgentsService.ts run            keep the public address open until stopped
 *   node cloudAgentsService.ts code [level]   print a one-time code for one app's sign-in
 *
 * Levels: read-only, approval-required (default), auto-accept-edits, auto, full-access.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { makeCloudAgents } from "./cloudAgents.ts";

const CHECK_INTERVAL_MS = 60_000;
const LEVELS = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];

const home = process.env.T3CODE_HOME ?? join(homedir(), ".t3");
const configPath =
  process.env.RELAY_CLOUD_AGENTS_CONFIG ??
  join(homedir(), ".config", "relay", "cloud-agents-service.json");

/** Read each time: the T3 service can restart on another port or version. */
const readRuntime = async () => {
  const path = join(home, "userdata", "server-runtime.json");
  return JSON.parse(await readFile(path, "utf8"));
};
const serverPort = async (): Promise<number | null> => {
  try {
    const { port } = await readRuntime();
    return typeof port === "number" ? port : null;
  } catch {
    return null;
  }
};
/** The running server's own build: an older `t3` on this computer refuses its database. */
const serverCommand = async () =>
  process.env.T3_BIN ??
  join(home, "runtime", "versions", String((await readRuntime()).serverVersion), "t3");

async function run() {
  const agents = makeCloudAgents(serverPort, { configPath });
  let last = "";
  const check = async () => {
    // Being started is the wish to be on, so nothing that happened before can leave this off.
    const status = JSON.stringify(await agents.turnOn());
    if (status !== last) console.log(new Date().toISOString(), status);
    last = status;
  };
  const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
  const stop = async () => {
    clearInterval(timer);
    await agents.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  await check();
}

async function code(level: string) {
  if (!LEVELS.includes(level)) throw new Error(`Choose a level: ${LEVELS.join(", ")}`);
  const port = await serverPort();
  if (port === null) throw new Error("T3 Code is not running.");
  const command = await serverCommand();
  const t3 = async (...args: string[]) =>
    (
      await promisify(execFile)(
        command,
        ["auth", "session", ...args, "--base-dir", home],
        { timeout: 60_000 },
      )
    ).stdout;
  const session = JSON.parse(
    await t3("issue", "--ttl", "2m", "--label", "Cloud apps sign-in code", "--json"),
  );
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/auth/pairing-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Cloud app", access: level }),
    });
    const issued = await response.json();
    if (!response.ok || issued.access !== level) {
      throw new Error(`T3 Code did not issue a code (${response.status}).`);
    }
    console.log(issued.credential);
    console.log(`Use it before ${new Date(issued.expiresAt).toLocaleTimeString()}.`);
  } finally {
    await t3("revoke", session.sessionId).catch(() => undefined);
  }
}

const [command, level = "approval-required"] = process.argv.slice(2);
try {
  if (command === "run") await run();
  else if (command === "code") await code(level);
  else throw new Error("Usage: cloudAgentsService.ts run | code [level]");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
