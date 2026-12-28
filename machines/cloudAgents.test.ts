import { mkdtemp, readFile, rm } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { startGateway, type Gateway } from "./cloudAgentGateway.ts";
import { makeCloudAgents, parseServeConfig, type RunTailscale } from "./cloudAgents.ts";

const HOST = "mac.tail1234.ts.net";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const AUTHORIZATION = `response_type=code&client_id=abc&redirect_uri=${encodeURIComponent(CALLBACK)}&state=%22%3E%3Cscript%3E`;

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };

describe("gateway", () => {
  let backend: Server;
  let gateway: Gateway;
  let seen: Seen[];

  beforeEach(async () => {
    seen = [];
    backend = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push({ method: request.method!, url: request.url!, headers: request.headers, body });
        const json = (status: number, value: unknown) => {
          response.writeHead(status, {
            "content-type": "application/json",
            "set-cookie": "session=secret",
          });
          response.end(JSON.stringify(value));
        };
        if (request.url === "/oauth/mcp/approval") {
          return json(200, { clientName: "<b>Claude</b>", redirectHost: "claude.ai" });
        }
        if (request.url === "/oauth/mcp/decision") {
          const { decision } = JSON.parse(body);
          return decision._tag === "deny" ||
            `${decision.access} ${decision.code}` === "approval-required SUPERVISED-ABCDEFGHJKLM"
            ? json(200, { redirectTo: `${CALLBACK}?ok` })
            : json(400, { message: "Unknown code." });
        }
        json(200, { ok: true });
      });
    });
    await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
    const port = (backend.address() as AddressInfo).port;
    gateway = await startGateway({ backendPort: async () => port, publicHost: HOST });
  });
  afterEach(async () => {
    await gateway.close();
    await new Promise((resolve) => backend.close(resolve));
  });

  const call = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port: gateway.port,
            path,
            method: init.method ?? "GET",
            headers: { host: HOST, ...init.headers },
          },
          (response) => {
            let body = "";
            response.on("data", (chunk) => (body += chunk));
            response.on("end", () =>
              resolve({ status: response.statusCode!, headers: response.headers, body }),
            );
          },
        );
        request.on("error", reject);
        request.end(init.body);
      },
    );

  it.each([
    "/",
    "/api/auth/session",
    "/ws",
    "/mcp/",
    "/mcp/up/x",
    "//mcp",
    "/mcp/../api/auth/session",
    "/%6dcp",
    "/mcp%2f..%2fapi",
    "http://x/mcp",
    "/oauth/token",
    "/oauth/mcp/approval",
    "/oauth/mcp/decision",
    "/constructor",
    "/__proto__",
  ])("never forwards %s", async (path) => {
    expect((await call(path, { method: "POST" })).status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("refuses other hosts and methods", async () => {
    expect((await call("/mcp", { headers: { host: "evil.example" } })).status).toBe(421);
    expect((await call("/mcp", { method: "PUT" })).status).toBe(405);
    expect(seen).toEqual([]);
  });

  it("forwards MCP with the token but no cookie, spoofed proxy or T3 header", async () => {
    const response = await call("/mcp", {
      method: "POST",
      body: "{}",
      headers: {
        authorization: "Bearer t",
        cookie: "session=x",
        "x-forwarded-proto": "http",
        "x-forwarded-host": "evil.example",
        "t3-sender-thread": "a/b/c",
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(seen[0]!.headers).toMatchObject({
      host: HOST,
      authorization: "Bearer t",
      "x-forwarded-proto": "https",
      "x-forwarded-host": HOST,
    });
    expect(seen[0]!.headers.cookie).toBeUndefined();
    expect(seen[0]!.headers["t3-sender-thread"]).toBeUndefined();
  });

  it("caps bodies tighter before sign-in", async () => {
    const body = "x".repeat(70_000);
    expect((await call("/mcp", { method: "POST", body })).status).toBe(413);
    expect(seen).toEqual([]);
    const headers = { authorization: "Bearer t" };
    expect((await call("/mcp", { method: "POST", body, headers })).status).toBe(200);
  });

  it("limits sign-in requests without limiting MCP", async () => {
    const path = "/.well-known/oauth-authorization-server";
    const statuses = await Promise.all(Array.from({ length: 121 }, () => call(path)));
    expect(statuses.filter(({ status }) => status === 429)).toHaveLength(1);
    expect((await call("/mcp")).status).toBe(200);
  });

  it("escapes what the app supplies on the approval page", async () => {
    const { status, body, headers } = await call(`/connect-agent?${AUTHORIZATION}`);
    expect(status).toBe(200);
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("<b>Claude</b>");
    expect(headers["content-security-policy"]).toContain("form-action 'self' https://claude.ai");
  });

  const submit = (extra: string) =>
    call("/connect-agent", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `${AUTHORIZATION}&${extra}`,
    });

  it("returns to the app after a good code or a denial", async () => {
    const good = await submit("action=approve&code=supervised-abcdefghjklm");
    expect([good.status, good.headers.location]).toEqual([303, `${CALLBACK}?ok`]);
    expect((await submit("action=deny&code=")).status).toBe(303);
  });

  it("asks again after a bad code, and never spends a device pairing code", async () => {
    expect((await submit("action=approve&code=READ-ZZZZZZZZZZZZ")).body).toContain("Unknown code.");
    seen.length = 0;
    expect((await submit("action=approve&code=ABCDEFGHJKLM")).status).toBe(400);
    expect(seen.map(({ url }) => url)).toEqual(["/oauth/mcp/approval"]);
  });
});

type Routes = Record<number, { target: string; funnel: boolean }>;

/** Keeps routes the way `tailscale serve status --json` reports them. */
function fakeTailscale(
  initial: Routes = {},
  options: { allowed?: boolean; running?: boolean; operator?: boolean } = {},
) {
  const routes: Routes = { ...initial };
  const node = {
    allowed: options.allowed ?? true,
    running: options.running ?? true,
    operator: options.operator ?? true,
  };
  const commands: string[] = [];
  const run: RunTailscale = async (args) => {
    if (args[0] === "status") {
      return {
        code: 0,
        output: JSON.stringify({
          BackendState: node.running ? "Running" : "Stopped",
          Self: { DNSName: `${HOST}.` },
        }),
      };
    }
    if (args[0] === "serve" && args[1] === "status") {
      const entries = Object.entries(routes);
      return {
        code: 0,
        output: JSON.stringify({
          TCP: Object.fromEntries(entries.map(([port]) => [port, { HTTPS: true }])),
          Web: Object.fromEntries(
            entries.map(([port, { target }]) => [
              `${HOST}:${port}`,
              { Handlers: { "/": { Proxy: target } } },
            ]),
          ),
          AllowFunnel: Object.fromEntries(
            entries.filter(([, { funnel }]) => funnel).map(([port]) => [`${HOST}:${port}`, true]),
          ),
        }),
      };
    }
    commands.push(args.join(" "));
    if (!node.operator) {
      return {
        code: 1,
        output:
          "error: Access denied: serve config denied\n\nUse 'sudo tailscale funnel'.\nTo not require root, use 'sudo tailscale set --operator=$USER' once.\n",
      };
    }
    const port = Number(/--https=(\d+)/.exec(args.join(" "))![1]);
    if (args.at(-1) === "off") delete routes[port];
    else if (!node.allowed) {
      return {
        code: null,
        output: "To enable, visit:\n\n  https://login.tailscale.com/f/funnel?node=n1\n",
      };
    } else routes[port] = { target: args.at(-1)!, funnel: true };
    return { code: 0, output: "" };
  };
  return { run, routes, commands, node };
}

describe("cloud agents", () => {
  let dir: string;
  let configPath: string;
  let nextPort: number;
  let open: Set<number>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cloud-agents-"));
    configPath = join(dir, "cloud-agents.json");
    nextPort = 5000;
    open = new Set();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const make = (run: RunTailscale, permit = async () => {}) =>
    makeCloudAgents(async () => 3773, {
      run,
      permit,
      configPath,
      start: async () => {
        const port = nextPort++;
        open.add(port);
        return { port, close: async () => void open.delete(port) };
      },
    });

  it("stays off, and touches nothing, until turned on", async () => {
    const tailscale = fakeTailscale();
    expect(await make(tailscale.run).status()).toEqual({ state: "off" });
    expect(tailscale.commands).toEqual([]);
    expect(open.size).toBe(0);
  });

  it("publishes the gateway on 443 and removes it when turned off", async () => {
    const tailscale = fakeTailscale();
    const agents = make(tailscale.run);
    const on = { state: "on", mcpUrl: `https://${HOST}/mcp` };
    expect(await agents.turnOn()).toEqual(on);
    expect(tailscale.routes[443]).toEqual({ target: "http://127.0.0.1:5000", funnel: true });
    expect(await agents.status()).toEqual(on);
    expect(tailscale.commands).toHaveLength(1);
    expect(await agents.turnOff()).toEqual({ state: "off" });
    expect(tailscale.routes).toEqual({});
    expect(open.size).toBe(0);
  });

  const privateRoute = (port = 3773) => ({ target: `http://127.0.0.1:${port}`, funnel: false });

  it("never makes another program's port public", async () => {
    const tailscale = fakeTailscale({ 443: privateRoute(9999) });
    const agents = make(tailscale.run);
    expect(await agents.turnOn()).toEqual({ state: "port-taken", moveTo: null });
    expect(await agents.move()).toEqual({ state: "port-taken", moveTo: null });
    expect(tailscale.commands).toEqual([]);
    delete tailscale.routes[443];
    expect(await agents.status()).toMatchObject({ state: "on" });
  });

  it("leaves Relay's private address alone until the person agrees to move it", async () => {
    const tailscale = fakeTailscale({ 443: privateRoute(), 8444: privateRoute(9999) });
    const agents = make(tailscale.run);
    expect(await agents.turnOn()).toEqual({ state: "port-taken", moveTo: 8445 });
    expect(await agents.status()).toEqual({ state: "port-taken", moveTo: 8445 });
    expect(await agents.turnOff()).toEqual({ state: "off" });
    expect(await agents.status()).toEqual({ state: "off" });
    // Declined: a later start that finds the port briefly empty must not take it.
    delete tailscale.routes[443];
    expect(await make(tailscale.run).status()).toEqual({ state: "off" });
    expect(tailscale.commands).toEqual([]);
  });

  it.each([true, false])(
    "takes 443 after the move restarts Relay (old route left behind: %s)",
    async (leftBehind) => {
      const tailscale = fakeTailscale({ 443: privateRoute() });
      const before = make(tailscale.run);
      await before.turnOn();
      expect(await before.move()).toEqual({ state: "port-taken", moveTo: 8444 });
      expect(tailscale.commands).toEqual([]);
      await before.stop();
      if (!leftBehind) delete tailscale.routes[443];
      tailscale.routes[8444] = privateRoute();
      expect(await make(tailscale.run).status()).toMatchObject({ state: "on" });
      expect(tailscale.routes[443]!.funnel).toBe(true);
      expect(tailscale.routes[8444]).toEqual(privateRoute());
      expect(JSON.parse(await readFile(configPath, "utf8")).moving).toBeUndefined();
    },
  );

  it("continues by itself once an admin allows Funnel or Tailscale connects", async () => {
    const tailscale = fakeTailscale({}, { allowed: false, running: false });
    const agents = make(tailscale.run);
    expect(await agents.turnOn()).toEqual({ state: "needs-tailscale", reason: "stopped" });
    tailscale.node.running = true;
    expect(await agents.status()).toEqual({
      state: "needs-approval",
      url: "https://login.tailscale.com/f/funnel?node=n1",
    });
    tailscale.node.allowed = true;
    expect(await agents.status()).toMatchObject({ state: "on" });
  });

  it("asks for permission on Linux, and asks again if the prompt is dismissed", async () => {
    const tailscale = fakeTailscale({}, { operator: false });
    let accepts = false;
    const agents = make(tailscale.run, async () => {
      tailscale.node.operator = accepts;
    });
    expect(await agents.turnOn()).toEqual({ state: "needs-permission" });
    expect(await agents.allow()).toEqual({ state: "needs-permission" });
    accepts = true;
    expect(await agents.allow()).toMatchObject({ state: "on" });
  });

  it("takes the address down on quit and brings it back on the next start", async () => {
    const tailscale = fakeTailscale();
    const first = make(tailscale.run);
    await first.turnOn();
    await first.stop();
    expect(tailscale.routes).toEqual({});
    await first.status();
    expect(tailscale.routes).toEqual({});
    expect(await make(tailscale.run).status()).toMatchObject({ state: "on" });
    expect(tailscale.routes[443]!.target).toBe("http://127.0.0.1:5001");
  });

  it("replaces its own route after a crash, and leaves a route someone else put there", async () => {
    const tailscale = fakeTailscale();
    await make(tailscale.run).turnOn();
    expect(await make(tailscale.run).status()).toMatchObject({ state: "on" });
    expect(tailscale.routes[443]!.target).toBe("http://127.0.0.1:5001");

    const theirs = { target: "http://127.0.0.1:9999", funnel: false };
    tailscale.routes[443] = theirs;
    await make(tailscale.run).turnOff();
    expect(tailscale.routes[443]).toEqual(theirs);
    expect(JSON.parse(await readFile(configPath, "utf8")).enabled).toBe(false);
  });

  it("finishes turning off once Tailscale answers again", async () => {
    const tailscale = fakeTailscale();
    let reachable = true;
    const agents = make((args, options) =>
      reachable
        ? tailscale.run(args, options)
        : Promise.resolve({ code: 1, output: "failed to connect to local Tailscale service" }),
    );
    await agents.turnOn();
    reachable = false;
    expect(await agents.turnOff()).toMatchObject({ state: "error" });
    expect(open.size).toBe(0);
    reachable = true;
    expect(await agents.status()).toEqual({ state: "off" });
    expect(tailscale.routes).toEqual({});
  });

  it("counts foreground and TCP routes as taken", () => {
    const config = parseServeConfig(
      JSON.stringify({
        TCP: { 8443: { TCPForward: "127.0.0.1:1" } },
        Foreground: { s: { TCP: { 443: { HTTPS: true } } } },
      }),
    );
    expect([...config.used].sort()).toEqual([443, 8443]);
  });
});
