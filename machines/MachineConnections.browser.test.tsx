import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import { MachinesUnifiedView } from "./MachineConnections";
import { LocalServerSection, MachinesPage } from "./MachinesPage";
import { SettingsRow } from "./settingsLayout";
import { useState } from "react";
import { useEnvironments } from "~/state/environments";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

function Machines({
  setEnabled,
  target = "",
}: {
  setEnabled: (id: EnvironmentId, enabled: boolean) => void;
  target?: string;
}) {
  const { environments } = useEnvironments();
  const [open, setOpen] = useState(false);
  return (
    <MachinesUnifiedView
      view="list"
      roomForMap={false}
      onViewChange={vi.fn()}
      primaryEnvironment={environments[1]!}
      listedEnvironments={environments.filter((e) => e.environmentId !== "local")}
      serverUpdatesAction={null}
      closeAddDialog={() => setOpen(false)}
      renderAddMachineDialog={(props) => (
        <AddEnvironmentDialog
          {...props}
          open={open}
          prefill={null}
          routeTarget={null}
          error={null}
          onOpenChange={setOpen}
          onErrorChange={vi.fn()}
          savedEnvironments={environments}
        />
      )}
      topologyView={null}
      localServerContent={<span>Network access</span>}
      localServerAdvanced={<span>Tailscale row</span>}
      isPrimaryReachableRemotely={false}
      localSharing={{
        servedByEnvironment: true,
        endpointUrl: null,
        endpoints: [],
        defaultEndpointKey: null,
        canEnableNetworkAccess: false,
      }}
      removingEnvironmentId={null}
      onSetEnabled={setEnabled}
      onSetPinned={vi.fn()}
      onRemove={vi.fn()}
      onAddRoute={vi.fn()}
      routingAndSharing={<span>Load balancing row</span>}
      initialHashTarget={target}
    />
  );
}
vi.mock("./accessEnvironments", async () => ({
  accessEnvironmentsAtom: (await import("effect/reactivity/Atom")).make([
    {
      environmentId: "local",
      canCreateLink: true,
      read: "pending",
      failure: null,
      lists: null,
      online: true,
      label: "Studio",
    },
  ]),
}));

vi.mock("./SharedThreadsSettings", () => ({ SharedThreadsSettings: () => null }));
vi.mock("./LinkedEnvironmentsSettings", () => ({
  LinkEnvironmentDialog: ({ trigger }: { trigger: React.ReactNode }) => trigger,
  peerLinkStatusText: () => "Not answering right now.",
  useForgetPeerLink: () => ({ busy: false, forget: vi.fn() }),
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    refresh: vi.fn(),
    data: atom ? { links: mock.links } : null,
  }),
}));

import * as Option from "effect/Option";

const mock = vi.hoisted(() => ({
  links: [] as unknown[],
  connect: vi.fn(async () => ({ _tag: "Success", value: "new" })),
  local: {
    environmentId: "local",
    label: "Studio",
    serverConfig: {
      hostname: "studio.local",
      environment: { platform: { machine: "desktop" }, capabilities: {} },
    },
    connection: { phase: "connected" },
    entry: { target: { _tag: "PrimaryConnectionTarget" }, enabled: true },
  },
  remote: {
    environmentId: "remote",
    label: "Laptop",
    refusedRouteIds: [],
    serverConfig: null,
    connection: { phase: "connected" },
    entry: { target: { _tag: "SshConnectionTarget", connectionId: "portable" }, enabled: true },
  },
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    environments: [
      {
        environmentId: "paused",
        label: "Sensor",
        serverConfig: null,
        connection: { phase: "offline" },
        entry: {
          target: { _tag: "BearerConnectionTarget", connectionId: "sensor" },
          enabled: false,
          profile: Option.none(),
          alternateRoutes: [
            {
              target: { _tag: "BearerConnectionTarget", connectionId: "alternate" },
              profile: Option.some({
                _tag: "BearerConnectionProfile",
                httpBaseUrl: "http://192.0.2.5:3000",
              }),
            },
          ],
        },
      },
      { ...mock.local, entry: { ...mock.local.entry, profile: Option.none() } },
      {
        ...mock.remote,
        entry: {
          ...mock.remote.entry,
          profile: Option.some({
            _tag: "SshConnectionProfile",
            target: { hostname: "192.0.2.2", alias: "Laptop", username: null, port: 22 },
          }),
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  usePrimaryEnvironment: () => mock.local,
  useRelayEnvironmentDiscovery: () => ({ environments: new Map() }),
}));
vi.mock("~/state/peerLinks", () => ({
  usePeerLinkHosts: () => [mock.local, mock.remote],
  useLinkableMachines: () => [
    {
      environmentId: "local",
      label: "Studio",
      connected: true,
      urls: ["https://studio.example.ts.net:8444"],
    },
  ],
  peerLinkEnvironment: {
    list: () => ({}),
    link: { permissionAtom: () => Atom.make(true) },
    unlink: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentsWithScope: (list: readonly { environmentId: string }[]) =>
    new Set(list.map((entry) => entry.environmentId)),
}));
vi.mock("~/state/peerPairingCode", async () => {
  const Result = await import("effect/Result");
  return { mintPairingCodeOn: async () => Result.succeed("CODE") };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mock.connect }));

vi.mock("./LinkSeveralEnvironments", () => ({
  LinkSeveralEnvironmentsDialog: ({
    environmentId,
    preset,
  }: {
    environmentId: string;
    preset: string[];
  }) => <div>{environmentId + " to " + preset.join(",")}</div>,
}));
it("reviews only new online destinations, then opens peer linking from the chosen source", async () => {
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  vi.stubGlobal("relayMachines", {
    snapshot: async () =>
      JSON.stringify(
        ["studio", "portable", "build", "archive", "sensor"].map((name, i) => ({
          id: name,
          name,
          online: i !== 4,
          alerts: [],
          ssh: { host: "192.0.2." + (i + 1), username: "tester", port: 2222 },
        })),
      ),
  });
  try {
    const setEnabled = vi.fn();
    await using screen = await render(<Machines setEnabled={setEnabled} />);
    await expect
      .element(screen.getByRole("switch", { name: "Switch on Sensor" }))
      .not.toBeChecked();
    expect(screen.getByText("build").query()).toBeNull();
    await screen.getByRole("button", { name: "Pair device" }).click();
    await page.getByRole("button", { name: "Open connection settings" }).click();
    await expect.element(screen.getByText("Network access")).toBeVisible();
    await screen.getByRole("button", { name: "Add machine" }).click();
    await page.getByRole("button", { name: /Connect all online/ }).click();
    await expect.element(page.getByRole("button", { name: "Connect selected (2)" })).toBeVisible();
    expect(mock.connect).not.toHaveBeenCalled();
    await page.getByRole("checkbox", { name: "archive" }).click();
    await page.getByRole("button", { name: "Connect selected (1)" }).click();
    expect(mock.connect).toHaveBeenCalledExactlyOnceWith({
      label: "build",
      target: { hostname: "192.0.2.3", alias: "192.0.2.3", username: "tester", port: 2222 },
    });
    await screen.getByRole("switch", { name: "Switch off Laptop" }).click();
    expect(setEnabled).toHaveBeenCalledWith("remote", false);
    await screen.getByRole("button", { name: "Inspect Laptop" }).click();
    await screen
      .getByRole("button", { name: /Agent access/ })
      .last()
      .click();
    await screen.getByRole("button", { name: /Link several/ }).click();
    await expect.element(page.getByText("remote to local")).toBeVisible();
  } finally {
    localStorage.removeItem("relay:machine-associations:v1");
    vi.unstubAllGlobals();
  }
});

it("updates a link that stopped answering to the machine's current address", async () => {
  mock.connect.mockClear();
  mock.links = [
    {
      environmentId: "local",
      label: "Studio",
      urls: ["https://studio.example.ts.net"],
      access: "full-access",
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
      lastError: null,
      status: "unreachable",
    },
  ];
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  vi.stubGlobal("relayMachines", { snapshot: async () => "[]" });
  try {
    await using screen = await render(<Machines setEnabled={vi.fn()} />);
    await screen.getByRole("button", { name: "Inspect Laptop" }).click();
    await screen
      .getByRole("button", { name: /Agent access/ })
      .last()
      .click();
    await screen.getByRole("button", { name: "Update link" }).click();
    await vi.waitFor(() =>
      expect(mock.connect).toHaveBeenCalledExactlyOnceWith({
        environmentId: "remote",
        input: {
          url: "https://studio.example.ts.net:8444",
          expectedEnvironmentId: "local",
          expectedLabel: "Studio",
          pairingCode: "CODE",
          access: "full-access",
        },
      }),
    );
  } finally {
    mock.links = [];
    vi.unstubAllGlobals();
  }
});

it("requires a choice for conflicting routes and keeps it across a rename without connecting", async () => {
  const key = "relay:machine-associations:v1";
  const setEnabled = vi.fn();
  mock.connect.mockClear();
  let machine = {
    id: "fixed-id",
    name: "studio",
    online: true,
    ssh: { host: "192.0.2.2", port: 22 },
    alerts: [],
  };
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  vi.stubGlobal("relayMachines", { snapshot: async () => JSON.stringify([machine]) });
  try {
    {
      await using screen = await render(<Machines setEnabled={setEnabled} />);
      const select = screen.getByRole("combobox", { name: "Environment for studio" });
      await expect.element(select).toHaveValue("");
      await screen.getByRole("button", { name: "Add machine" }).click();
      await expect.element(page.getByRole("dialog")).toBeVisible();
      expect(page.getByRole("button", { name: /Connect all online/ }).query()).toBeNull();
      await userEvent.keyboard("{Escape}");
      await select.selectOptions("remote");
      await screen.getByRole("button", { name: "Inspect Laptop" }).click();
      await screen.getByRole("button", { name: /^Advanced/ }).click();
      await expect.element(select).toHaveValue("remote");
      expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ "fixed-id": "remote" });
    }
    machine = { ...machine, name: "renamed", ssh: { host: "192.0.2.11", port: 22 } };
    await using screen = await render(<Machines setEnabled={setEnabled} />);
    await screen.getByRole("button", { name: "Inspect Laptop" }).click();
    await screen.getByRole("button", { name: /^Advanced/ }).click();
    const select = screen.getByRole("combobox", { name: "Environment for renamed" });
    await expect.element(select).toHaveValue("remote");
    await select.selectOptions("monitor-only");
    await expect.element(select).toHaveValue("monitor-only");
    expect(mock.connect).not.toHaveBeenCalled();
    expect(setEnabled).not.toHaveBeenCalled();
  } finally {
    localStorage.removeItem(key);
    vi.unstubAllGlobals();
  }
});

it("matches hubless Tailscale machines by IP and supports Connect all with default SSH settings", async () => {
  const key = "relay:machine-associations:v1";
  const setEnabled = vi.fn();
  mock.connect.mockClear();
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  vi.stubGlobal("relayMachines", {
    snapshot: async () =>
      JSON.stringify([
        {
          id: "ts-remote",
          name: "portable",
          hostname: "portable",
          dns: "portable.tail.example",
          ssh: { host: "portable.tail.example", username: null, port: null },
          ips: ["192.0.2.2"],
          source: "tailscale",
          os: "macOS",
          online: true,
          last_report: null,
          alerts: [],
        },
        {
          id: "ts-new",
          name: "worker",
          hostname: "worker",
          dns: "worker.tail.example",
          ssh: { host: "worker.tail.example", username: null, port: null },
          ips: ["192.0.2.8"],
          source: "tailscale",
          os: "linux",
          online: true,
          last_report: null,
          alerts: [],
        },
        {
          id: "ts-offline",
          name: "archive",
          hostname: "archive",
          dns: "archive.tail.example",
          ssh: { host: "archive.tail.example", username: null, port: null },
          ips: ["192.0.2.9"],
          source: "tailscale",
          os: "linux",
          online: false,
          last_report: "2d ago",
          alerts: [],
        },
      ]),
  });
  try {
    await using screen = await render(<Machines setEnabled={setEnabled} />);
    await screen.getByRole("button", { name: "Inspect Laptop" }).click();
    await screen.getByRole("button", { name: /^Advanced/ }).click();
    await expect
      .element(screen.getByRole("combobox", { name: "Environment for portable" }))
      .toHaveValue("remote");
    await screen.getByRole("button", { name: "Add machine" }).click();
    await expect.element(page.getByText(/Online · Not connected/)).toBeVisible();
    await expect.element(page.getByText(/linux · Tailscale/)).toBeVisible();
    await expect.element(page.getByText(/linux · Last seen 2d ago/)).toBeVisible();
    expect(page.getByText(/No report/).query()).toBeNull();

    await page.getByRole("button", { name: /Connect all online/ }).click();
    await expect
      .element(page.getByText("Default user@worker.tail.example · Port 22"))
      .toBeVisible();
    await page.getByRole("button", { name: "Connect selected (1)" }).click();
    expect(mock.connect).toHaveBeenCalledExactlyOnceWith({
      label: "worker",
      target: {
        hostname: "worker.tail.example",
        alias: "worker.tail.example",
        username: null,
        port: 22,
      },
    });
  } finally {
    localStorage.removeItem(key);
    vi.unstubAllGlobals();
  }
});

it("discovers and connects to a hub from the embedded Machines hub setup dialog", async () => {
  const setEnabled = vi.fn();
  let hubState = {
    configured: false,
    configUrl: null as string | null,
    baseUrl: null as string | null,
    dashboardUrl: null as string | null,
    mcpUrl: null as string | null,
    host: null as string | null,
    reachable: false,
    error: null as string | null,
    hubDevice: null as string | null,
    selfDevice: null as string | null,
    machinesCount: null as number | null,
    alertsCount: null as number | null,
    themeSync: null as boolean | null,
    isHostedHere: false,
    localHub: {
      platform: "darwin",
      installed: false,
      running: false,
      healthy: false,
      host: "100.64.0.10",
      port: 8765,
      url: "http://studio.tail.example:8765",
      machinesUrl: "http://studio.tail.example:8765/machines",
      mcpUrl: "http://studio.tail.example:8765/mcp",
      dataDir: "/tmp/relay-machines",
      logPath: "/tmp/relay-machines/logs/hub.log",
      reporterInstalled: false,
      tailscaleAvailable: true,
      tailscaleIp: "100.64.0.10",
      tailscaleName: "studio",
      tailscaleDns: "studio.tail.example",
      uvAvailable: true,
      pythonAvailable: true,
      pythonVersion: "3.13.0",
      canInstall: true,
      bundledSource: true,
    },
  };
  const hubConnect = vi.fn(async (url: string) => {
    hubState = {
      ...hubState,
      configured: true,
      configUrl: `${url}/machines`,
      baseUrl: url,
      dashboardUrl: `${url}/`,
      mcpUrl: `${url}/mcp`,
      host: "debian-stick:8765",
      reachable: true,
      hubDevice: "debian-stick",
      selfDevice: "studio",
      machinesCount: 3,
      alertsCount: 0,
      themeSync: true,
    };
    return JSON.stringify({ ok: true, status: hubState });
  });
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  vi.stubGlobal("relayMachines", {
    snapshot: async () => "[]",
    hubStatus: async () => JSON.stringify(hubState),
    hubScan: async () =>
      JSON.stringify([
        {
          name: "debian-stick",
          host: "debian-stick.tail.example",
          baseUrl: "http://debian-stick.tail.example:8765",
          machinesUrl: "http://debian-stick.tail.example:8765/machines",
          mcpUrl: "http://debian-stick.tail.example:8765/mcp",
          dashboardUrl: "http://debian-stick.tail.example:8765/",
          hubDevice: "debian-stick",
          machinesCount: 3,
          alertsCount: 0,
          themeSync: true,
        },
      ]),
    hubConnect,
    hubDisconnect: async () => JSON.stringify({ ok: true, status: hubState }),
    hubSetupLocal: async () => JSON.stringify({ ok: true, status: hubState }),
    hubControlLocal: async () => JSON.stringify({ ok: true, status: hubState }),
    hubInstallReporter: async () => JSON.stringify({ ok: true, status: hubState }),
    hubUninstallReporter: async () => JSON.stringify({ ok: true, status: hubState }),
  });
  try {
    await using screen = await render(<Machines setEnabled={setEnabled} />);
    await expect.element(screen.getByRole("button", { name: "Set up hub" })).toBeVisible();
    await screen.getByRole("button", { name: "Set up hub" }).click();
    await expect.element(page.getByText("debian-stick")).toBeVisible();
    await page.getByRole("button", { name: "Connect", exact: true }).first().click();
    expect(hubConnect).toHaveBeenCalledWith("http://debian-stick.tail.example:8765");
    await expect.element(page.getByRole("button", { name: "Open dashboard" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Enable reporting" })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect.element(screen.getByRole("button", { name: "Manage hub" })).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows monitored hub servers in the list without double-counting them in Add machine", async () => {
  const setEnabled = vi.fn();
  const hubUpdate = vi.fn(async () =>
    JSON.stringify({
      ok: true,
      message: "Updated Machines hub to 0.3.0.",
      status: {
        configured: true,
        configUrl: "http://100.100.156.42:8765/machines",
        baseUrl: "http://100.100.156.42:8765",
        dashboardUrl: "http://100.100.156.42:8765/",
        mcpUrl: "http://100.100.156.42:8765/mcp",
        host: "100.100.156.42:8765",
        reachable: true,
        error: null,
        hubDevice: "debian-stick",
        selfDevice: "studio",
        machinesCount: 2,
        alertsCount: 1,
        themeSync: true,
        serviceVersion: "0.3.0",
        bundledVersion: "0.3.0",
        updateAvailable: false,
        canSelfUpdate: true,
        isHostedHere: false,
        localHub: {
          platform: "darwin",
          installed: false,
          running: false,
          healthy: false,
          host: null,
          port: 8765,
          url: null,
          machinesUrl: null,
          mcpUrl: null,
          dataDir: "/tmp/relay-machines",
          logPath: "/tmp/relay-machines/logs/hub.log",
          reporterInstalled: false,
          tailscaleAvailable: true,
          tailscaleIp: "100.64.0.10",
          tailscaleName: "studio",
          tailscaleDns: "studio.tail.example",
          uvAvailable: true,
          pythonAvailable: true,
          pythonVersion: "3.13.0",
          canInstall: true,
          bundledSource: true,
        },
      },
    }),
  );
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  vi.stubGlobal("relayMachines", {
    snapshot: async () =>
      JSON.stringify([
        {
          id: "hub-dns",
          name: "debian-stick",
          source: "hub",
          description: "DNS server, always on",
          tags: ["always-on", "server"],
          os: "Debian GNU/Linux 13 (trixie)",
          online: true,
          last_report: "2m ago",
          ssh: { host: "100.100.156.42", username: "root", port: 22 },
          alerts: [],
        },
        {
          id: "hub-nvr",
          name: "nvr",
          source: "hub",
          description: "frigate + home assistant",
          tags: ["always-on", "server"],
          os: "Debian GNU/Linux 13 (trixie)",
          online: true,
          last_report: "2m ago",
          ssh: { host: "100.123.60.37", username: "root", port: 22 },
          alerts: [
            {
              device: "nvr",
              key: "disk:/mnt/nvr",
              level: "warning",
              message: "disk /mnt/nvr 92% full",
              since: 1,
            },
          ],
        },
      ]),
    hubStatus: async () =>
      JSON.stringify({
        configured: true,
        configUrl: "http://100.100.156.42:8765/machines",
        baseUrl: "http://100.100.156.42:8765",
        dashboardUrl: "http://100.100.156.42:8765/",
        mcpUrl: "http://100.100.156.42:8765/mcp",
        host: "100.100.156.42:8765",
        reachable: true,
        error: null,
        hubDevice: "debian-stick",
        selfDevice: "studio",
        machinesCount: 2,
        alertsCount: 1,
        themeSync: false,
        serviceVersion: "0.2.0",
        bundledVersion: "0.3.0",
        updateAvailable: true,
        canSelfUpdate: true,
        isHostedHere: false,
        localHub: {
          platform: "darwin",
          installed: false,
          running: false,
          healthy: false,
          host: null,
          port: 8765,
          url: null,
          machinesUrl: null,
          mcpUrl: null,
          dataDir: "/tmp/relay-machines",
          logPath: "/tmp/relay-machines/logs/hub.log",
          reporterInstalled: false,
          tailscaleAvailable: true,
          tailscaleIp: "100.64.0.10",
          tailscaleName: "studio",
          tailscaleDns: "studio.tail.example",
          uvAvailable: true,
          pythonAvailable: true,
          pythonVersion: "3.13.0",
          canInstall: true,
          bundledSource: true,
        },
      }),
    hubUpdate,
  });
  try {
    await using screen = await render(<Machines setEnabled={setEnabled} />);
    // Only the server that needs attention takes up room; the healthy one is behind one line.
    await expect.element(screen.getByText("nvr", { exact: true })).toBeVisible();
    expect(screen.getByText("debian-stick").query()).toBeNull();
    // No jarring inline Automatic select box on auto-monitored servers.
    expect(screen.getByRole("combobox", { name: "Environment for nvr" }).query()).toBeNull();
    // A dismissed alert stays hidden but its machine stays listed, and it can be brought back.
    const nvrAlert = screen.getByText("disk /mnt/nvr 92% full");
    await expect.element(screen.getByText(/1 alert$/)).toBeVisible();
    await screen.getByRole("button", { name: "Dismiss nvr: disk /mnt/nvr 92% full" }).click();
    await expect.element(nvrAlert).not.toBeInTheDocument();
    expect(screen.getByText(/1 alert$/).query()).toBeNull();
    await expect.element(screen.getByText("nvr", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "More machine options" }).click();
    await page.getByRole("menuitem", { name: "Show 1 dismissed alert" }).click();
    await expect.element(nvrAlert).toBeVisible();
    // Expanding reveals the environment match picker and description.
    await screen.getByRole("button", { name: /Monitored servers.*1 online/ }).click();
    await screen.getByRole("button", { name: "Inspect debian-stick" }).click();
    await expect.element(screen.getByText("DNS server, always on")).toBeVisible();
    await expect
      .element(screen.getByRole("combobox", { name: "Environment for debian-stick" }))
      .toBeVisible();
    // Neither monitored server is double-counted in Add machine -> Discovered on Tailscale.
    await screen.getByRole("button", { name: "Add machine" }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
    expect(page.getByRole("button", { name: /Connect all online/ }).query()).toBeNull();
    await userEvent.keyboard("{Escape}");
    // Quick Update hub button is visible and updates the hub.
    await expect.element(screen.getByRole("button", { name: "Update hub" })).toBeVisible();
    await screen.getByRole("button", { name: "Update hub" }).click();
    expect(hubUpdate).toHaveBeenCalledWith("{}");
  } finally {
    localStorage.removeItem("relay:machine-associations:v1");
    vi.unstubAllGlobals();
  }
});

it("keeps the rest of the page closed, and opens the part a settings link points to", async () => {
  vi.stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
  try {
    await using screen = await render(<Machines setEnabled={vi.fn()} />);
    await expect.element(screen.getByRole("button", { name: /Paired devices/ })).toBeVisible();
    expect(screen.getByText("Load balancing row").query()).toBeNull();
    await screen.rerender(<Machines setEnabled={vi.fn()} target="load-balancing" />);
    await expect.element(screen.getByText("Load balancing row")).toBeVisible();
    const paired = screen.getByRole("button", { name: /Paired devices/ });
    await expect.element(paired).toHaveAttribute("aria-expanded", "false");
    await screen.rerender(<Machines setEnabled={vi.fn()} target="network-access" />);
    await expect.element(screen.getByText("Network access")).toBeVisible();
    expect(screen.getByText("Tailscale row").query()).toBeNull();
    await screen.rerender(<Machines setEnabled={vi.fn()} target="tailscale-https" />);
    await expect.element(screen.getByText("Tailscale row")).toBeVisible();
    await screen.rerender(<Machines setEnabled={vi.fn()} target="all-clients" />);
    await expect.element(paired).toHaveAttribute("aria-expanded", "true");
  } finally {
    vi.unstubAllGlobals();
  }
});

/** The rows upstream's page passes in for this device, by the keys it gives them. */
function ThisDevice({ version }: { version: "update" | "version" }) {
  const { environments } = useEnvironments();
  return (
    <MachinesPage
      localServer={
        <LocalServerSection>
          <SettingsRow key={version} title="Version" description="0.1.19" />
          <SettingsRow key="network" title="Network access" description="On your local network" />
          <SettingsRow title="Tailscale HTTPS" description="https://studio.example.ts.net:8444" />
          <SettingsRow title="MCP URL" description="https://studio.example.ts.net:8444/mcp" />
        </LocalServerSection>
      }
      view="list"
      roomForMap
      onViewChange={vi.fn()}
      listedEnvironments={environments.filter((e) => e.environmentId !== "local")}
      loadBalancingEnvironments={[]}
      serverUpdatesAction={null}
      closeAddDialog={vi.fn()}
      renderAddMachineDialog={({ trigger }) => trigger}
      isPrimaryReachableRemotely={false}
      localSharing={{
        servedByEnvironment: true,
        endpointUrl: null,
        endpoints: [],
        defaultEndpointKey: null,
        canEnableNetworkAccess: false,
      }}
      removingEnvironmentId={null}
      onSetEnabled={vi.fn()}
      onSetPinned={vi.fn()}
      onRemove={vi.fn()}
      onAddRoute={vi.fn()}
    >
      {null}
    </MachinesPage>
  );
}

it("shows this device's everyday settings, and an update, but keeps the rest under Advanced", async () => {
  vi.stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    setLocalEnvironmentEnabled: vi.fn(),
  });
  vi.stubGlobal("relayMachines", {
    snapshot: async () => "[]",
    cloudAgents: async () => JSON.stringify({ state: "on", mcpUrl: "https://studio.ts.net/mcp" }),
  });
  try {
    await using screen = await render(<ThisDevice version="version" />);
    await screen.getByRole("button", { name: "Inspect this device" }).click();
    await expect.element(screen.getByText("Network access")).toBeVisible();
    await expect.element(screen.getByRole("switch", { name: "Local environment" })).toBeVisible();
    await expect.element(screen.getByRole("switch", { name: "Cloud apps" })).toBeChecked();
    const version = screen.getByText("Version", { exact: true });
    expect(version.query()).toBeNull();
    expect(screen.getByText("Tailscale HTTPS").query()).toBeNull();
    await screen.rerender(<ThisDevice version="update" />);
    await expect.element(version).toBeVisible();
    await screen.rerender(<ThisDevice version="version" />);
    await screen.getByRole("button", { name: /^Advanced/ }).click();
    await expect.element(version).toBeVisible();
    await expect.element(screen.getByText("Tailscale HTTPS")).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});
