import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { RelayMachines } from "./RelayMachines";

const { start, navigate, refreshProviders, environmentsRef } = vi.hoisted(() => ({
  start: vi.fn(async (_: unknown) => ({ _tag: "Success" })),
  navigate: vi.fn(),
  refreshProviders: vi.fn(async () => ({ _tag: "Success" })),
  environmentsRef: { current: [] as unknown[] },
}));
vi.mock("~/hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => "local",
    openScratchProject: async () => ({ id: "scratch" }),
  }),
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: environmentsRef.current, isReady: true }),
}));
vi.mock("~/state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  const serverConfig = {
    environment: { capabilities: { modelCatalogRefresh: false } },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultRuntimeMode: "full-access" as const,
      defaultModelSelection: { model: "standard", instanceId: "codex" },
    },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        provider: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "standard", name: "Standard Model", isCustom: false, capabilities: null },
          { slug: "fast", name: "Fast Model", isCustom: false, capabilities: null },
        ],
      },
    ],
  };
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make(new Map([["local", serverConfig]])),
    serverEnvironment: {
      ...actual.serverEnvironment,
      refreshProviders: {},
      configValueAtom: () => Atom.make(serverConfig),
    },
  };
});
vi.mock("~/state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    threadEnvironment: { startTurn: {} },
    environmentThreadShells: {
      environmentThreadsAtom: () => Atom.make([]),
    },
  };
});
vi.mock("~/state/use-orchestration-command", () => ({ useOrchestrationCommand: () => start }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => refreshProviders }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
}));

it("dismisses sidebar notifications, lets the user pick an investigation model, and uses Settings permissions", async () => {
  localStorage.removeItem("relay:dismissed-machine-alerts:v1");
  start.mockClear();
  navigate.mockClear();
  window.relayMachines = {
    snapshot: async () =>
      JSON.stringify([
        {
          id: "backup",
          name: "backup",
          online: false,
          alerts: [{ key: "late", message: "Late report", level: "warning", since: 100 }],
        },
        {
          id: "storage",
          name: "storage",
          online: true,
          alerts: [{ key: "disk", message: "Disk full", level: "critical", since: 200 }],
          disk: { used: 99, free: 1, mount: "/data" },
        },
      ]),
  };
  try {
    await using screen = await render(<RelayMachines />);
    // Critical alert appears first in the sidebar notification.
    await expect
      .element(screen.getByRole("button", { name: "Investigate storage — Disk full" }))
      .toBeVisible();

    await expect
      .element(screen.getByRole("button", { name: /Machines/ }))
      .toHaveTextContent("Machines1/2 online2");

    // Dismissing the critical alert moves to the next active alert; dismissing that hides the banner.
    await screen.getByRole("button", { name: "Dismiss storage — Disk full" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Investigate backup — Late report" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Dismiss backup — Late report" }).click();
    expect(screen.getByRole("button", { name: /Investigate/ }).query()).toBeNull();

    // The sidebar's alert count goes too.
    const summary = screen.getByRole("button", { name: /Machines/ });
    await expect.element(summary).toHaveTextContent("Machines1/2 online");

    // Alerts remain accessible inside the Machines popover.
    await screen.getByRole("button", { name: /Machines/ }).click();
    await expect.element(page.getByText(/99% used/)).toBeVisible();
    expect(start).not.toHaveBeenCalled();

    // Clicking Investigate opens the dialog with Settings' default model and permissions.
    await page.getByRole("button", { name: "Investigate backup — Late report" }).click();
    await expect.element(page.getByRole("heading", { name: "Investigate backup" })).toBeVisible();
    const permissions = page.getByRole("combobox", { name: "Investigation permissions" });
    await expect.element(permissions).toHaveTextContent("Full access");
    expect(start).not.toHaveBeenCalled();

    // Pick a different model and override permissions before launching the investigation.
    await page.getByRole("button", { name: "Investigation model: Standard Model" }).click();
    await page.getByRole("option", { name: /Fast Model/ }).click();
    await permissions.click();
    await page.getByRole("option", { name: "Auto" }).click();
    await expect.element(permissions).toHaveTextContent("Auto");
    await page.getByRole("button", { name: "Start investigation" }).click();

    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]?.[0]).toMatchObject({
      environmentId: "local",
      input: {
        runtimeMode: "auto",
        modelSelection: { model: "fast", instanceId: "codex" },
        message: { text: expect.stringContaining("Late report") },
        bootstrap: { createThread: { projectId: "scratch", runtimeMode: "auto" } },
      },
    });
    expect(JSON.stringify(start.mock.calls)).not.toContain("Disk full");
  } finally {
    localStorage.removeItem("relay:dismissed-machine-alerts:v1");
    delete window.relayMachines;
  }
});

it("hides unadded Tailscale peers while rendering added or monitored Tailscale machines cleanly", async () => {
  localStorage.setItem(
    "relay:machine-associations:v1",
    JSON.stringify({ "ts-linux": "monitor-only" }),
  );
  environmentsRef.current = [
    {
      environmentId: "local",
      label: "Desk-Mac",
      serverConfig: { hostname: "desk-mac.tail.example" },
      connection: { phase: "connected" },
      entry: {
        target: { _tag: "PrimaryConnectionTarget" },
        enabled: true,
        profile: { _tag: "None" },
      },
    },
  ];
  window.relayMachines = {
    snapshot: async () =>
      JSON.stringify([
        {
          id: "ts-mac",
          name: "desk-mac",
          hostname: "Desk-Mac",
          dns: "desk-mac.tail.example",
          ssh: { host: "desk-mac.tail.example", username: null, port: null },
          ips: ["192.0.2.1"],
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
          id: "ts-linux",
          name: "archive",
          hostname: "archive",
          dns: "archive.tail.example",
          ssh: { host: "archive.tail.example", username: null, port: null },
          ips: ["192.0.2.2"],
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
        {
          id: "ts-router",
          name: "gl-a1300",
          hostname: "GL-A1300",
          dns: "gl-a1300.tail.example",
          ssh: { host: "gl-a1300.tail.example", username: null, port: null },
          ips: ["192.0.2.3"],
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
          id: "ts-stale",
          name: "localhost-0",
          hostname: "localhost",
          dns: "localhost-0.tail.example",
          ssh: { host: "localhost-0.tail.example", username: null, port: null },
          ips: ["192.0.2.4"],
          source: "tailscale",
          os: "linux",
          online: false,
          last_report: "72d ago",
          load: null,
          ram: null,
          available: null,
          disk: null,
          alerts: [],
        },
      ]),
  };
  try {
    await using screen = await render(<RelayMachines />);
    await expect.element(screen.getByRole("button", { name: /1\/2 online/ })).toBeVisible();
    await screen.getByRole("button", { name: /Machines/ }).click();
    await expect.element(page.getByText(/macOS/)).toBeVisible();
    await expect.element(page.getByText(/· Tailscale/)).toBeVisible();
    await expect.element(page.getByText(/· Last seen 3h ago/)).toBeVisible();
    expect(page.getByText("gl-a1300").query()).toBeNull();
    expect(page.getByText("localhost-0").query()).toBeNull();
    expect(page.getByText(/No report/).query()).toBeNull();
  } finally {
    environmentsRef.current = [];
    localStorage.removeItem("relay:machine-associations:v1");
    delete window.relayMachines;
  }
});
