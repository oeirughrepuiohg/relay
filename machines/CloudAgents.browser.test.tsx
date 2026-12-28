import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { CloudAgentsGate, CloudAgentsRow, useCloudAgents } from "./CloudAgents";

function install(answers: Record<string, unknown>) {
  const cloudAgents = vi.fn(async (action: string) => JSON.stringify(answers[action]));
  window.relayMachines = { snapshot: async () => "[]", cloudAgents };
  return cloudAgents;
}
afterEach(() => {
  delete window.relayMachines;
  vi.unstubAllGlobals();
});

function Gate() {
  const cloudAgents = useCloudAgents();
  return cloudAgents.status?.state === "on" ? (
    <p>{cloudAgents.status.mcpUrl}</p>
  ) : (
    <CloudAgentsGate name="Studio" cloudAgents={cloudAgents} />
  );
}

it("turns on from the dialog and continues once Tailscale allows it", async () => {
  const answers: Record<string, unknown> = {
    status: { state: "off" },
    on: { state: "needs-approval", url: "https://login.tailscale.com/f/funnel?node=n1" },
  };
  install(answers);
  await render(<Gate />);
  await expect.element(page.getByText("Let cloud apps reach Studio?")).toBeVisible();
  await page.getByRole("button", { name: "Turn on" }).click();
  await expect.element(page.getByRole("button", { name: "Open Tailscale" })).toBeVisible();
  answers.status = { state: "on", mcpUrl: "https://mac.ts.net/mcp" };
  await expect.element(page.getByText("https://mac.ts.net/mcp"), { timeout: 8_000 }).toBeVisible();
});

it("moves Relay's private address off port 443, and reports a failed move", async () => {
  const cloudAgents = install({
    status: { state: "off" },
    on: { state: "port-taken", moveTo: 8444 },
    move: { state: "port-taken", moveTo: 8444 },
    off: { state: "off" },
  });
  const setTailscaleServeEnabled = vi.fn(async () => {
    throw new Error("Could not save.");
  });
  vi.stubGlobal("desktopBridge", { setTailscaleServeEnabled });
  await render(<Gate />);
  await page.getByRole("button", { name: "Turn on" }).click();
  await page.getByRole("button", { name: "Move and restart" }).click();
  await expect.element(page.getByText("Could not save.")).toBeVisible();
  expect(setTailscaleServeEnabled).toHaveBeenCalledWith({ enabled: true, port: 8444 });
  expect(cloudAgents).toHaveBeenLastCalledWith("off");
});

it("turns off from Settings without opening the dialog", async () => {
  const cloudAgents = install({
    status: { state: "on", mcpUrl: "https://mac.ts.net/mcp" },
    off: { state: "off" },
  });
  const onConnect = vi.fn();
  await render(<CloudAgentsRow onConnect={onConnect} />);
  const toggle = page.getByRole("switch", { name: "Cloud apps" });
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  expect(cloudAgents).toHaveBeenLastCalledWith("off");
  expect(onConnect).not.toHaveBeenCalled();
});
