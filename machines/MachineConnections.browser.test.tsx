import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import { MachinesUnifiedView } from "./MachineConnections";
import { useState } from "react";
import { useEnvironments } from "~/state/environments";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

function Machines({ setEnabled }: { setEnabled: (id: EnvironmentId, enabled: boolean) => void }) {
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
      isPrimaryReachableRemotely={false}
      localSharing={{
        servedByEnvironment: true,
        endpointUrl: null,
        endpoints: [],
        defaultEndpointKey: null,
      }}
      removingEnvironmentId={null}
      onSetEnabled={setEnabled}
      onSetPinned={vi.fn()}
      onRemove={vi.fn()}
      onAddRoute={vi.fn()}
      routingAndSharing={null}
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

vi.mock("./LinkedEnvironmentsSettings", () => ({
  LinkEnvironmentDialog: ({ trigger }: { trigger: React.ReactNode }) => trigger,
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({ refresh: vi.fn(), data: atom ? { links: [] } : null }),
}));

import * as Option from "effect/Option";

const mock = vi.hoisted(() => ({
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
  useRelayEnvironmentDiscovery: () => ({ environments: new Map() }),
}));
vi.mock("~/state/peerLinks", () => ({
  usePeerLinkHosts: () => [mock.local, mock.remote],
  peerLinkEnvironment: { list: () => ({}), link: { permissionAtom: () => Atom.make(true) } },
}));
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
    await page.getByRole("button", { name: "Open Server & Routes" }).click();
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
      .getByRole("button", { name: /Agent links/ })
      .last()
      .click();
    await screen.getByRole("button", { name: /Link several/ }).click();
    await expect.element(page.getByText("remote to local")).toBeVisible();
  } finally {
    localStorage.removeItem("relay:machine-associations:v1");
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
      await expect.element(select).toHaveValue("remote");
      expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ "fixed-id": "remote" });
    }
    machine = { ...machine, name: "renamed", ssh: { host: "192.0.2.11", port: 22 } };
    await using screen = await render(<Machines setEnabled={setEnabled} />);
    await screen.getByRole("button", { name: "Inspect Laptop" }).click();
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
