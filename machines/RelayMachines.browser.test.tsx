import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { RelayMachines } from "./RelayMachines";

const { start, navigate } = vi.hoisted(() => ({
  start: vi.fn(async (_: unknown) => ({ _tag: "Success" })),
  navigate: vi.fn(),
}));
vi.mock("~/hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => "local",
    openScratchProject: async () => ({ id: "scratch" }),
  }),
}));
vi.mock("~/state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  return {
    environmentServerConfigsAtom: Atom.make(
      new Map([
        [
          "local",
          {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              defaultModelSelection: { model: "standard", instanceId: "chosen" },
            },
            providers: [],
          },
        ],
      ]),
    ),
  };
});
vi.mock("~/state/threads", () => ({
  threadEnvironment: { startTurn: {} },
  environmentThreadShells: {},
}));
vi.mock("~/state/use-orchestration-command", () => ({ useOrchestrationCommand: () => start }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
}));

it("prioritizes critical alerts and launches only the selected investigation", async () => {
  window.relayMachines = {
    snapshot: async () =>
      JSON.stringify([
        {
          name: "backup",
          online: false,
          alerts: [{ key: "late", message: "Late report", level: "warning" }],
        },
        {
          name: "storage",
          online: true,
          alerts: [{ key: "disk", message: "Disk full", level: "critical" }],
          disk: { used: 99, free: 1, mount: "/data" },
        },
      ]),
  };
  await using screen = await render(<RelayMachines />);
  await expect
    .element(screen.getByRole("button", { name: "Investigate storage — Disk full" }))
    .toBeVisible();
  await screen.getByRole("button", { name: /Machines/ }).click();
  await expect.element(page.getByText(/99% used/)).toBeVisible();
  expect(start).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Investigate backup — Late report" }).click();
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    environmentId: "local",
    input: {
      runtimeMode: "approval-required",
      modelSelection: { model: "standard" },
      message: { text: expect.stringContaining("Late report") },
      bootstrap: { createThread: { projectId: "scratch" } },
    },
  });
  expect(JSON.stringify(start.mock.calls)).not.toContain("Disk full");
  delete window.relayMachines;
});
