import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { MachineConnections } from "./MachineConnections";
import * as Option from "effect/Option";

const mock = vi.hoisted(() => ({
  connect: vi.fn(async () => ({ _tag: "Success", value: "new" })),
  local: {
    environmentId: "local",
    serverConfig: { hostname: "studio.local" },
    connection: { phase: "connected" },
    entry: { target: { _tag: "PrimaryConnectionTarget" }, enabled: true },
  },
  remote: {
    environmentId: "remote",
    label: "Laptop",
    connection: { phase: "connected" },
    entry: { target: { _tag: "SshConnectionTarget" }, enabled: true },
  },
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    environments: [
      {
        environmentId: "paused",
        label: "Sensor",
        connection: { phase: "offline" },
        entry: {
          target: { _tag: "BearerConnectionTarget" },
          enabled: false,
          profile: Option.none(),
          alternateRoutes: [
            {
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
          profile: Option.some({ _tag: "SshConnectionProfile", target: { hostname: "192.0.2.2" } }),
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
}));
vi.mock("~/state/peerLinks", () => ({ usePeerLinkHosts: () => [mock.local, mock.remote] }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mock.connect }));
vi.mock("~/connection/onboarding", () => ({ connectSshEnvironment: {} }));
vi.mock("./LinkSeveralEnvironments", () => ({
  LinkSeveralEnvironmentsDialog: ({
    environmentId,
    preset,
  }: {
    environmentId: string;
    preset: string[];
  }) => <div>{environmentId + " to " + preset.join(",")}</div>,
}));
vi.mock("~/hooks/useScratchProject", () => ({ useScratchProject: () => ({}) }));
vi.mock("~/state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/server")>()),
  environmentServerConfigsAtom: {},
}));
vi.mock("~/state/threads", () => ({ threadEnvironment: {}, environmentThreadShells: {} }));
vi.mock("~/state/use-orchestration-command", () => ({ useOrchestrationCommand: () => vi.fn() }));
it("reviews only new online destinations, then opens peer linking from the chosen source", async () => {
  vi.stubGlobal("desktopBridge", {});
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
    await using screen = await render(<MachineConnections setEnabled={setEnabled} />);
    await expect
      .element(screen.getByRole("checkbox", { name: "Automatically connect to Sensor" }))
      .not.toBeChecked();
    await screen.getByRole("button", { name: "Connect all" }).click();
    await expect.element(page.getByRole("button", { name: "Connect selected (2)" })).toBeVisible();
    expect(mock.connect).not.toHaveBeenCalled();
    await page.getByRole("checkbox", { name: "archive" }).click();
    await page.getByRole("button", { name: "Connect selected (1)" }).click();
    expect(mock.connect).toHaveBeenCalledExactlyOnceWith({
      label: "build",
      target: { hostname: "192.0.2.3", alias: "192.0.2.3", username: "tester", port: 2222 },
    });
    await screen.getByRole("checkbox", { name: "Automatically connect to Laptop" }).click();
    expect(setEnabled).toHaveBeenCalledWith("remote", false);
    await screen.getByRole("button", { name: "Link agents from portable" }).click();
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
  vi.stubGlobal("desktopBridge", {});
  vi.stubGlobal("relayMachines", { snapshot: async () => JSON.stringify([machine]) });
  try {
    {
      await using screen = await render(<MachineConnections setEnabled={setEnabled} />);
      const select = screen.getByRole("combobox", { name: "Environment for studio" });
      await expect.element(select).toHaveValue("");
      expect(screen.getByRole("button", { name: "Connect all" }).query()).toBeNull();
      await select.selectOptions("remote");
      await expect.element(select).toHaveValue("remote");
      expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({ "fixed-id": "remote" });
    }
    machine = { ...machine, name: "renamed", ssh: { host: "192.0.2.11", port: 22 } };
    await using screen = await render(<MachineConnections setEnabled={setEnabled} />);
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
  vi.stubGlobal("desktopBridge", {});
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
    await using screen = await render(<MachineConnections setEnabled={setEnabled} />);
    await expect
      .element(screen.getByRole("combobox", { name: "Environment for portable" }))
      .toHaveValue("remote");
    await expect.element(screen.getByText(/Online · Not connected/)).toBeVisible();
    await expect.element(screen.getByText(/linux · Tailscale/)).toBeVisible();
    await expect.element(screen.getByText(/linux · Last seen 2d ago/)).toBeVisible();
    expect(screen.getByText(/No report/).query()).toBeNull();

    await screen.getByRole("button", { name: "Connect all" }).click();
    await expect.element(page.getByText("Default user@worker.tail.example · Port 22")).toBeVisible();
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
