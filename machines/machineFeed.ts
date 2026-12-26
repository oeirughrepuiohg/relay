import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

type Device = {
  name: string;
  os: string | null;
  online: boolean | null;
  last_report: string | null;
};
type Health = {
  hostname?: string;
  load?: number[];
  memory?: { total_gb: number; available_gb?: number };
  disks?: { mount: string; used_pct: number; free_gb: number }[];
};
type Alert = { device: string; level: string; message: string; since: number; key: string };

// Small read-only subset of Streamable HTTP. The renderer cannot choose the
// destination, tool, arguments or session, and never receives raw inventory.
export async function readFleet(endpoint: string) {
  const signal = AbortSignal.timeout(12000);
  const headers = new Headers({
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  });
  let id = 0;
  async function request(method: string, params: unknown, notify = false) {
    const number = ++id;
    const response = await fetch(endpoint, {
      redirect: "error",
      signal,
      headers,
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id: number }), method, params }),
    });
    if (!response.ok) throw Error("Machine service unavailable");
    const session = response.headers.get("mcp-session-id");
    if (session) headers.set("mcp-session-id", session);
    const body = await response.text();
    if (notify) return;
    const result = response.headers.get("content-type")?.includes("text/event-stream")
      ? body
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:") && line.slice(5).trim())
          .map((line) => JSON.parse(line.slice(5)))
          .find((item) => item.id === number)
      : JSON.parse(body);
    if (result?.id !== number || !result.result || result.result.isError)
      throw Error("Machine request failed");
    return result.result;
  }
  async function call<T>(
    name: "list_devices" | "device_health" | "active_alerts",
    args = {},
  ): Promise<T> {
    const reply = await request("tools/call", { name, arguments: args });
    return (
      reply.structuredContent?.result ??
      reply.structuredContent ??
      JSON.parse(reply.content[0].text)
    );
  }
  try {
    const hello = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "Relay", version: "1" },
    });
    headers.set("MCP-Protocol-Version", hello.protocolVersion);
    await request("notifications/initialized", {}, true);
    const devices = await call<Device[]>("list_devices");
    const alerts = await call<Alert[]>("active_alerts");
    const machines = await Promise.all(
      devices.map(async ({ name, os, online, last_report }) => {
        const report = await call<Health>("device_health", { name }).catch(() => null);
        const disk = report?.disks?.toSorted((a, b) => b.used_pct - a.used_pct)[0];
        return {
          name,
          os,
          online,
          last_report,
          hostname: report?.hostname,
          load: report?.load?.[0],
          ram: report?.memory?.total_gb,
          available: report?.memory?.available_gb,
          disk: disk && { mount: disk.mount, used: disk.used_pct, free: disk.free_gb },
          alerts: alerts
            .filter((a) => a.device === name)
            .sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"))
            .map(({ key, message, level, since }) => ({ key, message, level, since })),
        };
      }),
    );
    return machines;
  } finally {
    if (headers.has("mcp-session-id"))
      await fetch(endpoint, {
        method: "DELETE",
        redirect: "error",
        headers,
        signal: AbortSignal.timeout(2000),
      }).catch(() => {});
  }
}

let nextCheck = 0;
let pending: Promise<string> | undefined;
export function machineSnapshot() {
  if (pending && Date.now() < nextCheck) return pending;
  nextCheck = Date.now() + 30000;
  pending = (async () => {
    const config = await readFile(
      join(homedir(), ".config", "relay", "machines.json"),
      "utf8",
    ).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (config === null) return "null";
    const endpoint = new URL(JSON.parse(config).url);
    if (!["http:", "https:"].includes(endpoint.protocol)) throw Error("Invalid service URL");
    return JSON.stringify(await readFleet(endpoint.href));
  })().catch(() => JSON.stringify({ unavailable: true }));
  return pending;
}
