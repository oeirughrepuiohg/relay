import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { startGateway, type Gateway, type GatewayOptions } from "./cloudAgentGateway.ts";

/** Funnel also allows 8443 and 10000, but Claude refuses any port except 443. */
const PUBLIC_PORT = 443;
/** Where Relay's own private address can go instead; the ports Funnel could use stay free. */
const PRIVATE_PORTS = Array.from({ length: 100 }, (_, index) => 8444 + index);
const REPAIR_INTERVAL_MS = 60_000;
const COMMAND_TIMEOUT_MS = 15_000;
const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 5_000;
const POLL_MS = 100;
const FIND_TIMEOUT_MS = 10_000;
/** Time to type a password into the system prompt. */
const PERMIT_TIMEOUT_MS = 120_000;

export type CloudAgentsStatus =
  | { readonly state: "off" }
  | { readonly state: "needs-tailscale"; readonly reason: "missing" | "stopped" }
  /** Linux: only root may change routes until this user is made Tailscale's operator. */
  | { readonly state: "needs-permission" }
  /** Funnel or HTTPS is off for the tailnet; an admin turns it on at `url`. */
  | { readonly state: "needs-approval"; readonly url: string }
  /** `moveTo` is set when Relay's own private address holds the port and can move there. */
  | { readonly state: "port-taken"; readonly moveTo: number | null }
  | { readonly state: "on"; readonly mcpUrl: string }
  | { readonly state: "error"; readonly message: string };

type Saved = {
  readonly enabled: boolean;
  /** Relay's private route the person agreed to move, in case it outlives the restart. */
  readonly moving?: string;
};

export type RunTailscale = (
  args: readonly string[],
) => Promise<{ readonly code: number | null; readonly output: string }>;

/** A running `tailscale funnel`. Tailscale drops its route the moment the command ends. */
export type Funnel = {
  readonly output: () => string;
  readonly running: () => boolean;
  /** Resolves once the command has ended. */
  readonly close: () => Promise<void>;
};
export type OpenFunnel = (args: readonly string[]) => Funnel;

export type CloudAgentsDeps = {
  readonly run?: RunTailscale;
  readonly open?: OpenFunnel;
  readonly permit?: () => Promise<void>;
  readonly configPath?: string;
  readonly start?: (options: GatewayOptions) => Promise<Gateway>;
};

const TAILSCALE_BINARIES: readonly string[] =
  process.platform === "win32"
    ? ["tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"]
    : [
        "tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/bin/tailscale",
      ];

/** Without a terminal, the Mac app's binary opens the app instead of running the command. */
const TAILSCALE_ENV = { ...process.env, TAILSCALE_BE_CLI: "1" };

class TailscaleMissing extends Error {}

function runBinary(
  binary: string,
  args: readonly string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      env: TAILSCALE_ENV,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    const stop = () => {
      child.kill();
      finish(null);
    };
    const timer = setTimeout(stop, timeoutMs);
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", (error) => {
      clearTimeout(timer);
      settled = true;
      reject(error);
    });
    child.on("close", finish);
  });
}

let tailscale = "tailscale";

const runTailscale: RunTailscale = async (args) => {
  for (const binary of TAILSCALE_BINARIES) {
    try {
      const result = await runBinary(binary, args);
      tailscale = binary;
      return result;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  throw new TailscaleMissing();
};

/**
 * Runs a command until standard input closes. The system closes it however Relay ends, a crash or
 * a forced quit included, so the public address cannot outlive Relay.
 */
export const SUPERVISOR = `
const [, command, ...args] = process.argv;
const child = require("node:child_process").spawn(command, args, {
  stdio: ["ignore", "inherit", "inherit"],
  windowsHide: true,
});
const stop = () => child.kill();
child.on("error", () => process.exit(127));
child.on("exit", (code) => process.exit(code ?? 1));
process.stdin.on("end", stop).on("error", stop).resume();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
`;

export function openSupervised(command: string, args: readonly string[]): Funnel {
  const child = spawn(process.execPath, ["-e", SUPERVISOR, "--", command, ...args], {
    env: { ...TAILSCALE_ENV, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let running = true;
  const read = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-16_384);
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  child.stdin.on("error", () => undefined);
  const ended = new Promise<void>((resolve) => {
    const finish = () => {
      running = false;
      resolve();
    };
    child.on("error", finish);
    child.on("close", finish);
  });
  return {
    output: () => output,
    running: () => running,
    close: () => {
      child.stdin.end();
      return ended;
    },
  };
}

/** Asks for the password in the desktop's own prompt; a dismissed prompt just leaves it unset. */
const permitOnLinux = async () => {
  await runBinary(
    "pkexec",
    ["tailscale", "set", `--operator=${userInfo().username}`],
    PERMIT_TIMEOUT_MS,
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown) => (isRecord(value) ? value : {});

type ServeConfig = {
  /** Ports with any route, private or public, background or foreground. */
  readonly used: ReadonlySet<number>;
  /** `/` proxy target per port, only where that is the port's single route. */
  readonly onlyRoot: ReadonlyMap<number, string>;
  readonly funneled: ReadonlySet<number>;
};

const portOf = (hostPort: string) => Number(hostPort.slice(hostPort.lastIndexOf(":") + 1));

export function parseServeConfig(raw: string): ServeConfig {
  const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
  const root = record(parsed);
  const used = new Set<number>();
  const targets = new Map<number, string[]>();
  const funneled = new Set<number>();
  for (const config of [root, ...Object.values(record(root.Foreground)).map(record)]) {
    for (const port of Object.keys(record(config.TCP))) used.add(Number(port));
    for (const [hostPort, web] of Object.entries(record(config.Web))) {
      const port = portOf(hostPort);
      used.add(port);
      for (const [mount, handler] of Object.entries(record(record(web).Handlers))) {
        const proxy = record(handler).Proxy;
        const target = mount === "/" && typeof proxy === "string" ? proxy : "";
        targets.set(port, [...(targets.get(port) ?? []), target]);
      }
    }
    for (const [hostPort, allowed] of Object.entries(record(config.AllowFunnel))) {
      if (allowed === true) funneled.add(portOf(hostPort));
    }
  }
  const onlyRoot = new Map(
    [...targets].flatMap(([port, list]) =>
      list.length === 1 && list[0] ? [[port, list[0]] as const] : [],
    ),
  );
  return { used, onlyRoot, funneled };
}

const loopback = (port: number) => `http://127.0.0.1:${port}`;
const isDenied = (output: string) => /access denied|--operator/i.test(output);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const APPROVAL_LINK = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+(?=\s)/;
const freePrivatePort = (config: ServeConfig) =>
  PRIVATE_PORTS.find((port) => !config.used.has(port)) ?? null;

export function makeCloudAgents(
  backendPort: GatewayOptions["backendPort"],
  deps: CloudAgentsDeps = {},
) {
  const run = deps.run ?? runTailscale;
  const open = deps.open ?? ((args) => openSupervised(tailscale, args));
  const start = deps.start ?? startGateway;
  const permit = deps.permit ?? permitOnLinux;
  const configPath = deps.configPath ?? join(homedir(), ".config", "relay", "cloud-agents.json");
  let gateway: { readonly gateway: Gateway; readonly publicHost: string } | null = null;

  let funnel: Funnel | null = null;
  /** The gateway port of a route Relay closed but has not yet seen gone. */
  let closing: number | null = null;
  let stopped = false;
  /** The person tried to turn this on, so the dialog and Settings both show what is in the way. */
  let askedToMove = false;

  const load = async (): Promise<Saved> => {
    try {
      const saved = record(JSON.parse(await readFile(configPath, "utf8")));
      return {
        enabled: saved.enabled === true,
        ...(typeof saved.moving === "string" ? { moving: saved.moving } : {}),
      };
    } catch {
      return { enabled: false };
    }
  };
  const save = async (saved: Saved) => {
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
  };

  const readServe = async () => {
    const { code, output } = await run(["serve", "status", "--json"]);
    if (code !== 0) throw new Error("Could not read Tailscale's current routes.");
    return parseServeConfig(output);
  };
  const servesOurs = (config: ServeConfig, gatewayPort: number) =>
    config.onlyRoot.get(PUBLIC_PORT) === loopback(gatewayPort);

  const heldByRelay = async (config: ServeConfig) => {
    const port = await backendPort();
    return port !== null && config.onlyRoot.get(PUBLIC_PORT) === loopback(port);
  };

  /** Closes the gateway first, so nothing answers even if Tailscale is slow to let go. */
  const takeDown = async () => {
    const serving = gateway;
    const route = funnel;
    gateway = null;
    funnel = null;
    if (serving !== null && route !== null) closing = serving.gateway.port;
    await Promise.all([serving?.gateway.close(), route?.close()]);
  };
  const confirmClosed = async () => {
    if (closing === null) return;
    const deadline = Date.now() + CLOSE_TIMEOUT_MS;
    while (servesOurs(await readServe(), closing)) {
      if (Date.now() > deadline) throw new Error("Tailscale did not remove the public address.");
      await sleep(POLL_MS);
    }
    closing = null;
  };

  const connect = async (saved: Saved): Promise<CloudAgentsStatus> => {
    const status = await run(["status", "--json"]);
    const node = record(status.output.trim().startsWith("{") ? JSON.parse(status.output) : {});
    const self = record(node.Self);
    const dnsName = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
    if (node.BackendState !== "Running" || dnsName === "") {
      return { state: "needs-tailscale", reason: "stopped" };
    }

    await confirmClosed();
    let before = await readServe();
    if (saved.moving !== undefined && before.onlyRoot.get(PUBLIC_PORT) === saved.moving) {
      const { output } = await run(["serve", `--https=${PUBLIC_PORT}`, "--set-path=/", "off"]);
      before = await readServe();
      if (before.used.has(PUBLIC_PORT) && isDenied(output)) return { state: "needs-permission" };
    }
    // Funnel publishes everything on a port, so only ever take it with nothing else on it.
    const ours = gateway !== null && servesOurs(before, gateway.gateway.port);
    if (before.used.has(PUBLIC_PORT) && !ours) {
      await takeDown();
      if (!(await heldByRelay(before))) return { state: "port-taken", moveTo: null };
      // Left on, the next start would race Relay's private address for the port.
      await save({ enabled: false });
      askedToMove = true;
      return { state: "port-taken", moveTo: freePrivatePort(before) };
    }

    const on: CloudAgentsStatus = { state: "on", mcpUrl: `https://${dnsName}/mcp` };
    const upToDate = gateway?.publicHost === dnsName && funnel?.running() === true;
    if (ours && upToDate && before.funneled.has(PUBLIC_PORT)) return on;

    await takeDown();
    await confirmClosed();
    await save({ enabled: true });
    const opened = await start({ backendPort, publicHost: dnsName });
    gateway = { gateway: opened, publicHost: dnsName };
    // Without `--bg` the route belongs to this command and is never saved by Tailscale.
    const route = open(["funnel", "--yes", `--https=${PUBLIC_PORT}`, loopback(opened.port)]);
    funnel = route;
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    for (;;) {
      const running = route.running();
      const now = await readServe();
      if (running && servesOurs(now, opened.port) && now.funneled.has(PUBLIC_PORT)) return on;
      // It prints the approval link, then waits for the approval indefinitely.
      if (!running || APPROVAL_LINK.test(route.output()) || Date.now() > deadline) break;
      await sleep(POLL_MS);
    }
    await takeDown();
    const link = APPROVAL_LINK.exec(route.output())?.[0];
    if (link !== undefined) return { state: "needs-approval", url: link };
    if (isDenied(route.output())) return { state: "needs-permission" };
    return { state: "error", message: "Tailscale did not open the public address." };
  };

  // One operation at a time: status polls, the switch and quit all change the same route.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <A>(operation: () => Promise<A>): Promise<A> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };
  const guarded = (operation: () => Promise<CloudAgentsStatus>) =>
    exclusive(async (): Promise<CloudAgentsStatus> => {
      try {
        return await operation();
      } catch (error) {
        return error instanceof TailscaleMissing
          ? { state: "needs-tailscale", reason: "missing" }
          : { state: "error", message: error instanceof Error ? error.message : String(error) };
      }
    });

  return {
    /** Also repairs: a wanted address that went away, or was waiting for approval, comes back. */
    status: () =>
      guarded(async () => {
        const saved = await load();
        if (stopped) return { state: "off" };
        if (saved.enabled) return connect(saved);
        await confirmClosed();
        if (askedToMove) {
          const config = await readServe();
          if (await heldByRelay(config)) {
            return { state: "port-taken", moveTo: freePrivatePort(config) };
          }
          askedToMove = false;
        }
        return { state: "off" };
      }),
    turnOn: () =>
      guarded(async () => {
        const saved = { ...(await load()), enabled: true };
        await save(saved);
        return connect(saved);
      }),
    /** The person agreed to move Relay's private address; the restart that moves it comes next. */
    move: () =>
      guarded(async () => {
        const port = await backendPort();
        const config = await readServe();
        if (port === null || !(await heldByRelay(config))) return connect(await load());
        await save({ enabled: true, moving: loopback(port) });
        return { state: "port-taken", moveTo: freePrivatePort(config) };
      }),
    allow: () =>
      guarded(async () => {
        await permit();
        const saved = await load();
        return saved.enabled ? connect(saved) : { state: "off" };
      }),
    turnOff: () =>
      guarded(async () => {
        askedToMove = false;
        await save({ enabled: false });
        await takeDown();
        await confirmClosed();
        return { state: "off" };
      }),
    /** Quit. If this is cut short, the supervisor still ends the route when Relay's process does. */
    stop: () =>
      exclusive(async () => {
        // A status poll that arrives while Relay quits must not reopen the address.
        stopped = true;
        await takeDown();
      }),
  };
}

const peerNames = (peer: Record<string, unknown>) => {
  const dnsName = typeof peer.DNSName === "string" ? peer.DNSName.replace(/\.$/, "") : "";
  const addresses: readonly unknown[] = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : [];
  return { dnsName, names: [dnsName, dnsName.split(".")[0], ...addresses] };
};

/** The host in a link's address: a URL, or `user@host` for SSH. */
const hostOf = (address: string) => {
  try {
    const { hostname } = new URL(address.includes("://") ? address : `ssh://${address}`);
    return hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
};

/**
 * The public address of a linked computer, which only that computer can turn on. Its own private
 * Relay address can hold port 443 too and serves the same sign-in, so that is told apart by a page
 * the gateway never passes on.
 */
export async function findCloudAgents(
  address: string,
  deps: { readonly run?: RunTailscale; readonly get?: typeof fetch } = {},
): Promise<CloudAgentsStatus> {
  const run = deps.run ?? runTailscale;
  const get = deps.get ?? fetch;
  try {
    const { output } = await run(["status", "--json"]);
    const status = record(output.trim().startsWith("{") ? JSON.parse(output) : {});
    if (status.BackendState !== "Running") return { state: "needs-tailscale", reason: "stopped" };
    const host = hostOf(address);
    const dnsName = Object.values(record(status.Peer))
      .map((peer) => peerNames(record(peer)))
      .find((peer) => peer.dnsName !== "" && host !== "" && peer.names.includes(host))?.dnsName;
    if (dnsName === undefined) return { state: "off" };
    const origin = `https://${dnsName}`;
    const ask = (path: string) =>
      get(`${origin}${path}`, { redirect: "error", signal: AbortSignal.timeout(FIND_TIMEOUT_MS) });
    const [signIn, privatePage] = await Promise.all([
      ask("/.well-known/oauth-protected-resource/mcp"),
      ask("/.well-known/t3/environment"),
    ]);
    if (!signIn.ok || privatePage.status !== 404) return { state: "off" };
    const mcpUrl = `${origin}/mcp`;
    return record(await signIn.json()).resource === mcpUrl
      ? { state: "on", mcpUrl }
      : { state: "off" };
  } catch (error) {
    // Nothing answering is what a computer with Cloud apps off looks like.
    return error instanceof TailscaleMissing
      ? { state: "needs-tailscale", reason: "missing" }
      : { state: "off" };
  }
}

export type CloudAgents = ReturnType<typeof makeCloudAgents>;

let instance: CloudAgents | null = null;

/** Called once at startup, when the backend's port can first be read. */
export function startCloudAgents(backendPort: GatewayOptions["backendPort"]): () => Promise<void> {
  const agents = makeCloudAgents(backendPort);
  instance = agents;
  void agents.status();
  // Relay can start before Tailscale does, and nobody may have Settings open to notice.
  const repair = setInterval(() => void agents.status(), REPAIR_INTERVAL_MS);
  repair.unref();
  return () => {
    clearInterval(repair);
    return agents.stop();
  };
}

const FIND = "find:";

export async function cloudAgentsAction(action: string): Promise<CloudAgentsStatus> {
  if (action.startsWith(FIND)) return findCloudAgents(action.slice(FIND.length));
  if (instance === null) return { state: "error", message: "Relay is still starting." };
  if (action === "on") return instance.turnOn();
  if (action === "off") return instance.turnOff();
  if (action === "allow") return instance.allow();
  if (action === "move") return instance.move();
  return instance.status();
}
