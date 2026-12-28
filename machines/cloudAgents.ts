import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { startGateway, type Gateway, type GatewayOptions } from "./cloudAgentGateway.ts";

/** Funnel's allowed ports. Claude documents 443 only, so it goes first. */
const FUNNEL_PORTS = [443, 8443, 10000] as const;
const COMMAND_TIMEOUT_MS = 15_000;
/** Time to type a password into the system prompt. */
const PERMIT_TIMEOUT_MS = 120_000;

export type CloudAgentsStatus =
  | { readonly state: "off" }
  | { readonly state: "needs-tailscale"; readonly reason: "missing" | "stopped" }
  /** Linux: only root may change routes until this user is made Tailscale's operator. */
  | { readonly state: "needs-permission" }
  /** Funnel or HTTPS is off for the tailnet; an admin turns it on at `url`. */
  | { readonly state: "needs-approval"; readonly url: string }
  | { readonly state: "ports-taken" }
  | { readonly state: "on"; readonly mcpUrl: string; readonly standardPort: boolean }
  | { readonly state: "error"; readonly message: string };

type Saved = {
  readonly enabled: boolean;
  /** The route Relay last added, so it can recognize and remove only its own. */
  readonly route: { readonly servePort: number; readonly gatewayPort: number } | null;
};

export type RunTailscale = (
  args: readonly string[],
  options?: { readonly until?: RegExp },
) => Promise<{ readonly code: number | null; readonly output: string }>;

export type CloudAgentsDeps = {
  readonly run?: RunTailscale;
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

class TailscaleMissing extends Error {}

function runBinary(
  binary: string,
  args: readonly string[],
  until?: RegExp,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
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
      // `tailscale funnel` prints an approval link, then waits for it indefinitely.
      if (until?.test(output)) stop();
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

const runTailscale: RunTailscale = async (args, options) => {
  for (const binary of TAILSCALE_BINARIES) {
    try {
      return await runBinary(binary, args, options?.until);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
  }
  throw new TailscaleMissing();
};

/** Asks for the password in the desktop's own prompt; a dismissed prompt just leaves it unset. */
const permitOnLinux = async () => {
  await runBinary(
    "pkexec",
    ["tailscale", "set", `--operator=${userInfo().username}`],
    undefined,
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

const gatewayTarget = (port: number) => `http://127.0.0.1:${port}`;

export function makeCloudAgents(
  backendPort: GatewayOptions["backendPort"],
  deps: CloudAgentsDeps = {},
) {
  const run = deps.run ?? runTailscale;
  const start = deps.start ?? startGateway;
  const permit = deps.permit ?? permitOnLinux;
  const configPath = deps.configPath ?? join(homedir(), ".config", "relay", "cloud-agents.json");
  let gateway: { readonly gateway: Gateway; readonly publicHost: string } | null = null;

  let stopped = false;

  const load = async (): Promise<Saved> => {
    try {
      const saved = record(JSON.parse(await readFile(configPath, "utf8")));
      const route = record(saved.route);
      return {
        enabled: saved.enabled === true,
        route:
          typeof route.servePort === "number" && typeof route.gatewayPort === "number"
            ? { servePort: route.servePort, gatewayPort: route.gatewayPort }
            : null,
      };
    } catch {
      return { enabled: false, route: null };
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
  const isOurs = (config: ServeConfig, route: NonNullable<Saved["route"]>) =>
    config.onlyRoot.get(route.servePort) === gatewayTarget(route.gatewayPort);

  const removeRoute = async (route: Saved["route"]) => {
    if (route === null || !isOurs(await readServe(), route)) return;
    await run(["funnel", `--https=${route.servePort}`, "--set-path=/", "off"]);
    if (isOurs(await readServe(), route)) {
      throw new Error("Tailscale did not remove the public address.");
    }
  };
  const closeGateway = async () => {
    const open = gateway;
    gateway = null;
    await open?.gateway.close();
  };

  const connect = async (saved: Saved): Promise<CloudAgentsStatus> => {
    const status = await run(["status", "--json"]);
    const node = record(status.output.trim().startsWith("{") ? JSON.parse(status.output) : {});
    const self = record(node.Self);
    const dnsName = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
    if (node.BackendState !== "Running" || dnsName === "") {
      return { state: "needs-tailscale", reason: "stopped" };
    }

    const before = await readServe();
    const previous = saved.route !== null && isOurs(before, saved.route) ? saved.route : null;
    // Funnel publishes everything on a port, so only ever take one with nothing else on it.
    const servePort =
      previous?.servePort ?? FUNNEL_PORTS.find((candidate) => !before.used.has(candidate));
    if (servePort === undefined) return { state: "ports-taken" };

    const publicHost = servePort === 443 ? dnsName : `${dnsName}:${servePort}`;
    if (gateway?.publicHost !== publicHost) {
      await closeGateway();
      gateway = { gateway: await start({ backendPort, publicHost }), publicHost };
    }
    const route = { servePort, gatewayPort: gateway.gateway.port };
    const on: CloudAgentsStatus = {
      state: "on",
      mcpUrl: `https://${publicHost}/mcp`,
      standardPort: servePort === 443,
    };
    if (isOurs(before, route) && before.funneled.has(servePort)) return on;

    // Saved first, so a crash after the command still leaves a route Relay can recognize.
    await save({ enabled: true, route });
    const { output } = await run(
      ["funnel", "--bg", "--yes", `--https=${servePort}`, gatewayTarget(route.gatewayPort)],
      { until: /https:\/\/login\.tailscale\.com\/\S+\s/ },
    );
    const after = await readServe();
    if (isOurs(after, route) && after.funneled.has(servePort)) return on;
    const link = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/.exec(output)?.[0];
    if (link !== undefined) return { state: "needs-approval", url: link };
    if (/access denied|--operator/i.test(output)) return { state: "needs-permission" };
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
        // Tailscale could not remove the route when this was turned off; finish that now.
        if (saved.route !== null) {
          await removeRoute(saved.route);
          await save({ enabled: false, route: null });
        }
        return { state: "off" };
      }),
    turnOn: () =>
      guarded(async () => {
        const saved = { ...(await load()), enabled: true };
        await save(saved);
        return connect(saved);
      }),
    allow: () =>
      guarded(async () => {
        await permit();
        const saved = await load();
        return saved.enabled ? connect(saved) : { state: "off" };
      }),
    turnOff: () =>
      guarded(async () => {
        const saved = await load();
        await save({ ...saved, enabled: false });
        await closeGateway();
        await removeRoute(saved.route);
        await save({ enabled: false, route: null });
        return { state: "off" };
      }),
    /** Quit: nothing may stay public that points at a port Relay no longer owns. */
    stop: () =>
      exclusive(async () => {
        // A status poll that arrives while Relay quits must not reopen the address.
        stopped = true;
        if (gateway === null) return;
        await closeGateway();
        await removeRoute((await load()).route).catch(() => undefined);
      }),
  };
}

export type CloudAgents = ReturnType<typeof makeCloudAgents>;

let instance: CloudAgents | null = null;

/** Called once at startup, when the backend's port can first be read. */
export function startCloudAgents(backendPort: GatewayOptions["backendPort"]): () => Promise<void> {
  const agents = makeCloudAgents(backendPort);
  instance = agents;
  void agents.status();
  return agents.stop;
}

export async function cloudAgentsAction(action: string): Promise<CloudAgentsStatus> {
  if (instance === null) return { state: "error", message: "Relay is still starting." };
  if (action === "on") return instance.turnOn();
  if (action === "off") return instance.turnOff();
  if (action === "allow") return instance.allow();
  return instance.status();
}
