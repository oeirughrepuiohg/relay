import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { RelayMachines } from "./RelayMachines";

const { start, navigate, refreshProviders } = vi.hoisted(() => ({
  start: vi.fn(async (_: unknown) => ({ _tag: "Success" })),
  navigate: vi.fn(),
  refreshProviders: vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock("~/hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => "local",
    openScratchProject: async () => ({ id: "scratch" }),
  }),
}));
vi.mock("~/state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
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
vi.mock("~/state/threads", () => ({
  threadEnvironment: { startTurn: {} },
  environmentThreadShells: {},
}));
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

    // Dismissing the critical alert moves to the next active alert; dismissing that hides the banner.
    await screen.getByRole("button", { name: "Dismiss storage — Disk full" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Investigate backup — Late report" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Dismiss backup — Late report" }).click();
    expect(screen.getByRole("button", { name: /Investigate/ }).query()).toBeNull();

    // Alerts remain accessible inside the Machines popover.
    await screen.getByRole("button", { name: /Machines/ }).click();
    await expect.element(page.getByText(/99% used/)).toBeVisible();
    expect(start).not.toHaveBeenCalled();

    // Clicking Investigate opens the model picker dialog and shows the configured permissions mode.
    await page.getByRole("button", { name: "Investigate backup — Late report" }).click();
    await expect.element(page.getByRole("heading", { name: "Investigate backup" })).toBeVisible();
    await expect.element(page.getByText(/Permissions: Full access \(from Settings\)/)).toBeVisible();
    expect(start).not.toHaveBeenCalled();

    // Pick a different model before launching the investigation.
    await page.getByRole("button", { name: "Investigation model" }).click();
    await page.getByRole("option", { name: /Fast Model/ }).click();
    await page.getByRole("button", { name: "Start investigation" }).click();

    await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]?.[0]).toMatchObject({
      environmentId: "local",
      input: {
        runtimeMode: "full-access",
        modelSelection: { model: "fast", instanceId: "codex" },
        message: { text: expect.stringContaining("Late report") },
        bootstrap: { createThread: { projectId: "scratch", runtimeMode: "full-access" } },
      },
    });
    expect(JSON.stringify(start.mock.calls)).not.toContain("Disk full");
  } finally {
    localStorage.removeItem("relay:dismissed-machine-alerts:v1");
    delete window.relayMachines;
  }
});
