import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { summarizeMachineHealth } from "../../app/machineTray.ts";
import {
  clearMachinesConfig,
  comparePackageVersions,
  discoverTailscaleMachines,
  isHubUpdateAvailable,
  mergeMachines,
  normalizeHubUrl,
  parseTailscaleStatus,
  probeHub,
  readMachinesConfig,
  resolveMachineSnapshot,
  scanTailnetForHubs,
  writeMachinesConfig,
  type Machine,
} from "./machineFeed.ts";

const NOW = Date.parse("2026-12-26T20:00:00Z");

function sampleHubMachine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "hub-workstation",
    name: "workstation",
    hostname: "workstation.local",
    dns: "workstation.tail.example",
    ssh: { host: "192.0.2.10", username: "ops", port: 2222 },
    source: "hub",
    os: "Ubuntu 24.04",
    online: true,
    last_report: "2m ago",
    load: 0.4,
    ram: 32,
    available: 20,
    disk: { mount: "/", used: 42, free: 180 },
    alerts: [],
    ...overrides,
  };
}

describe("parseTailscaleStatus", () => {
  it("maps computers and servers while filtering mobile devices and external/Mullvad nodes", () => {
    const status = {
      BackendState: "Running",
      User: {
        "101": { LoginName: "owner@example.com" },
        "202": { LoginName: "other@example.com" },
        "303": { LoginName: "tagged-devices" },
        "404": { LoginName: "mullvad" },
      },
      Self: {
        ID: "node-self",
        HostName: "Desk-Mac",
        DNSName: "desk-mac.tail.example.",
        OS: "macOS",
        UserID: 101,
        TailscaleIPs: ["192.0.2.1", "2001:db8::1"],
        Online: true,
        LastSeen: "0001-01-01T00:00:00Z",
        InNetworkMap: true,
      },
      Peer: {
        "k-linux-online": {
          ID: "node-server",
          HostName: "build-box",
          DNSName: "build-box.tail.example.",
          OS: "linux",
          UserID: 101,
          TailscaleIPs: ["192.0.2.2", "2001:db8::2"],
          Online: true,
          ExitNodeOption: true,
          LastSeen: "0001-01-01T00:00:00Z",
          InNetworkMap: true,
        },
        "k-linux-offline": {
          ID: "node-archive",
          HostName: "archive",
          DNSName: "archive.tail.example.",
          OS: "linux",
          UserID: 101,
          TailscaleIPs: ["192.0.2.3"],
          Online: false,
          LastSeen: "2026-12-26T17:00:00Z",
          InNetworkMap: true,
        },
        "k-tagged-server": {
          ID: "node-tagged",
          HostName: "ci-runner",
          DNSName: "ci-runner.tail.example.",
          OS: "freebsd",
          UserID: 303,
          Tags: ["tag:server"],
          TailscaleIPs: ["192.0.2.4"],
          Online: true,
          LastSeen: "0001-01-01T00:00:00Z",
          InNetworkMap: true,
        },
        "k-ios": {
          ID: "node-phone",
          HostName: "Phone",
          DNSName: "phone.tail.example.",
          OS: "iOS",
          UserID: 101,
          TailscaleIPs: ["192.0.2.20"],
          Online: true,
        },
        "k-android": {
          ID: "node-tablet",
          HostName: "Tablet",
          DNSName: "tablet.tail.example.",
          OS: "android",
          UserID: 101,
          TailscaleIPs: ["192.0.2.21"],
          Online: true,
        },
        "k-mullvad-location": {
          ID: "node-mullvad-1",
          HostName: "us-nyc-wg-001",
          DNSName: "us-nyc-wg-001.mullvad.ts.net.",
          OS: "linux",
          UserID: 404,
          TailscaleIPs: ["198.51.100.1"],
          Online: true,
          Location: { Country: "United States", City: "New York" },
        },
        "k-mullvad-tag": {
          ID: "node-mullvad-2",
          HostName: "exit-node",
          DNSName: "exit-node.tail.example.",
          OS: "linux",
          UserID: 303,
          Tags: ["tag:mullvad-exit-node"],
          TailscaleIPs: ["198.51.100.2"],
          Online: true,
        },
        "k-sharee": {
          ID: "node-shared",
          HostName: "friend-box",
          DNSName: "friend-box.tail.example.",
          OS: "linux",
          UserID: 101,
          ShareeNode: true,
          TailscaleIPs: ["198.51.100.3"],
          Online: true,
        },
        "k-other-user": {
          ID: "node-other-user",
          HostName: "colleague-laptop",
          DNSName: "colleague-laptop.tail.example.",
          OS: "windows",
          UserID: 202,
          TailscaleIPs: ["198.51.100.4"],
          Online: true,
        },
        "k-no-ips": {
          ID: "node-empty",
          HostName: "ghost",
          DNSName: "ghost.tail.example.",
          OS: "linux",
          UserID: 101,
          TailscaleIPs: [],
          Online: false,
        },
      },
    };

    const machines = parseTailscaleStatus(status, NOW);
    expect(machines).toEqual([
      {
        id: "node-self",
        name: "desk-mac",
        hostname: "Desk-Mac",
        dns: "desk-mac.tail.example",
        ssh: { host: "desk-mac.tail.example", username: null, port: null },
        ips: ["192.0.2.1", "2001:db8::1"],
        source: "tailscale",
        os: "macOS",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
      {
        id: "node-server",
        name: "build-box",
        hostname: "build-box",
        dns: "build-box.tail.example",
        ssh: { host: "build-box.tail.example", username: null, port: null },
        ips: ["192.0.2.2", "2001:db8::2"],
        source: "tailscale",
        os: "linux",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
      {
        id: "node-tagged",
        name: "ci-runner",
        hostname: "ci-runner",
        dns: "ci-runner.tail.example",
        ssh: { host: "ci-runner.tail.example", username: null, port: null },
        ips: ["192.0.2.4"],
        source: "tailscale",
        os: "freebsd",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
      {
        id: "node-archive",
        name: "archive",
        hostname: "archive",
        dns: "archive.tail.example",
        ssh: { host: "archive.tail.example", username: null, port: null },
        ips: ["192.0.2.3"],
        source: "tailscale",
        os: "linux",
        online: false,
        last_report: "3h ago",
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
    ]);
  });

  it("falls back to IPv4 for ssh.host when MagicDNS is absent and returns null when logged out", () => {
    const running = parseTailscaleStatus(
      {
        BackendState: "Running",
        Self: {
          ID: "node-1",
          HostName: "workstation",
          DNSName: "",
          OS: "windows",
          UserID: 1,
          TailscaleIPs: ["203.0.113.5"],
          Online: true,
        },
      },
      NOW,
    );
    expect(running).toHaveLength(1);
    expect(running?.[0]?.ssh).toEqual({ host: "203.0.113.5", username: null, port: null });

    expect(parseTailscaleStatus({ BackendState: "NeedsLogin", Self: null }, NOW)).toBeNull();
    expect(parseTailscaleStatus({ BackendState: "Stopped", Self: { ID: "x" } }, NOW)).toBeNull();
  });
});

describe("discoverTailscaleMachines", () => {
  it("tries candidate paths in order without shell interpolation", async () => {
    const runner = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("not found"), { code: "ENOENT" }))
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          BackendState: "Running",
          Self: {
            ID: "node-mac",
            HostName: "studio",
            DNSName: "studio.tail.example.",
            OS: "macOS",
            UserID: 1,
            TailscaleIPs: ["192.0.2.9"],
            Online: true,
          },
        }),
      });

    const result = await discoverTailscaleMachines(
      runner,
      ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
      NOW,
    );
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]?.[0]).toBe(
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    );
    expect(runner.mock.calls[1]?.[1]).toEqual(["status", "--json"]);
    expect(result?.map((m) => m.name)).toEqual(["studio"]);
  });
});

describe("mergeMachines", () => {
  it("keeps hub machines first, deduplicates by DNS/hostname/IP, and never collides on IPv4 first octet", () => {
    const hub = [
      sampleHubMachine({
        id: "hub-1",
        name: "workstation",
        hostname: "ws-box",
        dns: "workstation.tail.example",
        ssh: { host: "192.0.2.10", username: "ops", port: 22 },
      }),
      sampleHubMachine({
        id: "hub-2",
        name: "custom-alias",
        hostname: null,
        dns: null,
        ssh: { host: "192.0.2.11", username: null, port: null },
      }),
    ];
    const tailscale: Machine[] = [
      {
        id: "ts-1",
        name: "workstation",
        hostname: "ws-box",
        dns: "workstation.tail.example",
        ssh: { host: "workstation.tail.example", username: null, port: null },
        ips: ["192.0.2.10"],
        source: "tailscale",
        os: "linux",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
      {
        id: "ts-2",
        name: "renamed-in-hub",
        hostname: "renamed-in-hub",
        dns: "renamed-in-hub.tail.example",
        ssh: { host: "renamed-in-hub.tail.example", username: null, port: null },
        ips: ["192.0.2.11"],
        source: "tailscale",
        os: "linux",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
      {
        id: "ts-3",
        name: "laptop",
        hostname: "laptop",
        dns: "laptop.tail.example",
        ssh: { host: "laptop.tail.example", username: null, port: null },
        // Same 192.0.2.x subnet as hub machines, different host — must NOT deduplicate!
        ips: ["192.0.2.12"],
        source: "tailscale",
        os: "macOS",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
    ];

    const merged = mergeMachines(hub, tailscale);
    expect(merged.map((m) => ({ id: m.id, name: m.name, source: m.source }))).toEqual([
      { id: "hub-1", name: "workstation", source: "hub" },
      { id: "hub-2", name: "custom-alias", source: "hub" },
      { id: "ts-3", name: "laptop", source: "tailscale" },
    ]);
  });
});

describe("resolveMachineSnapshot", () => {
  const tsMachine: Machine = {
    id: "ts-laptop",
    name: "laptop",
    hostname: "laptop",
    dns: "laptop.tail.example",
    ssh: { host: "laptop.tail.example", username: null, port: null },
    ips: ["192.0.2.12"],
    source: "tailscale",
    os: "macOS",
    online: true,
    last_report: null,
    load: null,
    ram: null,
    available: null,
    disk: null,
    alerts: [],
  };

  it("discovers Tailscale machines when machines.json is absent", async () => {
    const fetchHub = vi.fn();
    const result = await resolveMachineSnapshot({
      readConfig: async () => null,
      fetchHub,
      discoverTailscale: async () => [tsMachine],
    });
    expect(fetchHub).not.toHaveBeenCalled();
    expect(result).toEqual([tsMachine]);
  });

  it("returns null when neither machines.json nor Tailscale is available", async () => {
    const result = await resolveMachineSnapshot({
      readConfig: async () => null,
      discoverTailscale: async () => null,
    });
    expect(result).toBeNull();
  });

  it("merges hub and extra Tailscale machines when both are available", async () => {
    const hubMachine = sampleHubMachine();
    const result = await resolveMachineSnapshot({
      readConfig: async () => ({ url: "http://monitor.example:8765/machines" }),
      fetchHub: async () => [hubMachine],
      discoverTailscale: async () => [tsMachine],
    });
    expect(result).toEqual([hubMachine, tsMachine]);
  });

  it("gracefully falls back to Tailscale machines when the configured hub is unreachable", async () => {
    const result = await resolveMachineSnapshot({
      readConfig: async () => ({ url: "http://monitor.example:8765/machines" }),
      fetchHub: async () => {
        throw new Error("connection refused");
      },
      discoverTailscale: async () => [tsMachine],
    });
    expect(result).toEqual([tsMachine]);
  });

  it("returns offline when the configured hub is unreachable and Tailscale is unavailable", async () => {
    const result = await resolveMachineSnapshot({
      readConfig: async () => ({ url: "http://monitor.example:8765/machines" }),
      fetchHub: async () => {
        throw new Error("connection refused");
      },
      discoverTailscale: async () => null,
    });
    expect(result).toBe("offline");
  });
});

describe("summarizeMachineHealth", () => {
  it("formats crisp tray summaries with and without alerts", () => {
    expect(summarizeMachineHealth(null)).toBeNull();
    expect(summarizeMachineHealth("offline")).toEqual({
      summary: "Machines unavailable",
      alerts: [],
    });

    const onlineOnly = [
      sampleHubMachine({ id: "a", name: "alpha", online: true, alerts: [] }),
      sampleHubMachine({ id: "b", name: "beta", online: true, alerts: [] }),
      sampleHubMachine({ id: "c", name: "gamma", online: false, alerts: [] }),
    ];
    expect(summarizeMachineHealth(onlineOnly)).toEqual({
      summary: "2/3 online",
      alerts: [],
    });

    const withOneAlert = [
      ...onlineOnly.slice(0, 2),
      sampleHubMachine({
        id: "c",
        name: "gamma",
        online: false,
        alerts: [{ device: "gamma", key: "disk", level: "warning", message: "Disk high", since: 1 }],
      }),
    ];
    expect(summarizeMachineHealth(withOneAlert)?.summary).toBe("2/3 online · 1 alert");

    const withTwoAlerts = [
      sampleHubMachine({
        id: "a",
        name: "alpha",
        online: true,
        alerts: [{ device: "alpha", key: "mem", level: "critical", message: "Low RAM", since: 2 }],
      }),
      withOneAlert[2]!,
    ];
    const summarized = summarizeMachineHealth(withTwoAlerts);
    expect(summarized?.summary).toBe("1/2 online · 2 alerts");
    expect(summarized?.alerts.map((a) => a.level)).toEqual(["critical", "warning"]);

    const hubWithExtraTailscale: Machine[] = [
      ...onlineOnly,
      {
        id: "ts-router",
        name: "gl-a1300",
        hostname: "GL-A1300",
        dns: "gl-a1300.tail.example",
        ssh: { host: "gl-a1300.tail.example", username: null, port: null },
        source: "tailscale",
        os: "linux",
        online: true,
        last_report: null,
        load: null,
        ram: null,
        available: null,
        disk: null,
        alerts: [],
      },
    ];
    expect(summarizeMachineHealth(hubWithExtraTailscale)).toEqual({
      summary: "2/3 online",
      alerts: [],
    });
  });
});

describe("normalizeHubUrl, probeHub, scanTailnetForHubs, and machines.json I/O", () => {
  it("normalizes bare hostnames, IPs, custom ports, and /machines URLs", () => {
    expect(normalizeHubUrl("monitor")).toEqual({
      baseUrl: "http://monitor:8765",
      machinesUrl: "http://monitor:8765/machines",
      healthUrl: "http://monitor:8765/health",
      mcpUrl: "http://monitor:8765/mcp",
      dashboardUrl: "http://monitor:8765/",
      host: "monitor:8765",
    });
    expect(normalizeHubUrl("100.64.0.10:9000/machines")).toMatchObject({
      baseUrl: "http://100.64.0.10:9000",
      machinesUrl: "http://100.64.0.10:9000/machines",
      mcpUrl: "http://100.64.0.10:9000/mcp",
    });
    expect(normalizeHubUrl("https://hub.tail.example")).toMatchObject({
      baseUrl: "https://hub.tail.example",
      machinesUrl: "https://hub.tail.example/machines",
    });
    expect(() => normalizeHubUrl("")).toThrow();
    expect(() => normalizeHubUrl("http://user:pass@monitor:8765")).toThrow();
    expect(() => normalizeHubUrl("ftp://monitor")).toThrow();
  });

  it("probes /health first and falls back to /machines for older hubs", async () => {
    const modernFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("http://monitor:8765/health");
      return new Response(
        JSON.stringify({
          ok: true,
          service: "relay-machines",
          hub_device: "monitor",
          hub_dns: "monitor.tail.example",
          self_device: "mac-studio",
          machines_count: 3,
          alerts_count: 1,
          theme_sync: true,
          package_version: "0.3.0",
          install_mode: "docker",
          can_self_update: true,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const modern = await probeHub("monitor", 2000, modernFetch);
    expect(modern).toMatchObject({
      ok: true,
      baseUrl: "http://monitor:8765",
      hubDevice: "monitor",
      machinesCount: 3,
      alertsCount: 1,
      themeSync: true,
      packageVersion: "0.3.0",
      installMode: "docker",
      canSelfUpdate: true,
    });

    const legacyFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/health")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify([sampleHubMachine()]), { status: 200 });
    }) as unknown as typeof fetch;

    const legacy = await probeHub("monitor", 2000, legacyFetch);
    expect(legacy).toMatchObject({
      ok: true,
      machinesCount: 1,
      alertsCount: 0,
      themeSync: null,
    });

    const forbiddenFetch = vi.fn(async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    const forbidden = await probeHub("monitor", 2000, forbiddenFetch);
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error).toContain("Tailscale account");
    }
  });

  it("scans online Tailscale peers for running hubs and skips offline ones", async () => {
    const probedUrls: string[] = [];
    const found = await scanTailnetForHubs({
      discoverTailscale: async () => [
        sampleHubMachine({ id: "a", name: "mac-studio", dns: "mac-studio.tail.example", online: true }),
        sampleHubMachine({ id: "b", name: "offline-box", dns: "offline.tail.example", online: false }),
        sampleHubMachine({ id: "c", name: "debian-stick", dns: "debian-stick.tail.example", online: true }),
      ],
      probe: async (url) => {
        probedUrls.push(url);
        if (url.includes("debian-stick")) {
          return {
            ok: true,
            ...normalizeHubUrl(url),
            hubDevice: "debian-stick",
            hubDns: "debian-stick.tail.example",
            selfDevice: "mac-studio",
            machinesCount: 4,
            alertsCount: 0,
            themeSync: true,
          };
        }
        return { ok: false, error: "refused" };
      },
    });
    expect(probedUrls).toEqual([
      "http://mac-studio.tail.example:8765",
      "http://debian-stick.tail.example:8765",
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      name: "debian-stick",
      baseUrl: "http://debian-stick.tail.example:8765",
      machinesCount: 4,
    });
  });

  it("writes, reads, and clears machines.json cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-hub-cfg-"));
    const cfgFile = join(dir, "relay", "machines.json");
    try {
      expect(await readMachinesConfig(cfgFile)).toBeNull();
      const written = await writeMachinesConfig("monitor", cfgFile);
      expect(written.machinesUrl).toBe("http://monitor:8765/machines");
      expect(await readMachinesConfig(cfgFile)).toEqual({ url: "http://monitor:8765/machines" });
      await clearMachinesConfig(cfgFile);
      expect(await readMachinesConfig(cfgFile)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("compares hub package versions and detects when an update is needed", () => {
    expect(comparePackageVersions("0.3.0", "0.2.0")).toBeGreaterThan(0);
    expect(comparePackageVersions("0.3.0", "0.3.0")).toBe(0);
    expect(comparePackageVersions("0.2.9", "0.3.0")).toBeLessThan(0);
    expect(
      isHubUpdateAvailable({
        reachable: true,
        themeSync: null,
        serviceVersion: null,
        bundledVersion: "0.3.0",
      }),
    ).toBe(true);
    expect(
      isHubUpdateAvailable({
        reachable: true,
        themeSync: true,
        serviceVersion: "0.2.0",
        bundledVersion: "0.3.0",
      }),
    ).toBe(true);
    expect(
      isHubUpdateAvailable({
        reachable: true,
        themeSync: true,
        serviceVersion: "0.3.0",
        bundledVersion: "0.3.0",
      }),
    ).toBe(false);
    expect(
      isHubUpdateAvailable({
        reachable: false,
        themeSync: false,
        serviceVersion: "0.1.0",
        bundledVersion: "0.3.0",
      }),
    ).toBe(false);
  });
});
