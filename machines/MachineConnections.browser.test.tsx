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
vi.mock("~/state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("~/state/threads", () => ({ threadEnvironment: {}, environmentThreadShells: {} }));
vi.mock("~/state/use-orchestration-command", () => ({ useOrchestrationCommand: () => vi.fn() }));
it("reviews only new online destinations, then opens peer linking from the chosen source", async () => {
  vi.stubGlobal("desktopBridge", {});
  vi.stubGlobal("relayMachines", {
    snapshot: async () =>
      JSON.stringify(
        ["studio", "portable", "build", "archive", "sensor"].map((name, i) => ({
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
    vi.unstubAllGlobals();
  }
});
