import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { ComputerUseSection } from "./ComputerUseSection";

const COMMAND = "/Users/me/Library/Application Support/Relay/computer-use-server";
const entry = (enabled: boolean, access: string): McpServerConfig => ({
  enabled,
  transport: {
    type: "stdio",
    command: COMMAND,
    args: [],
    env: [{ name: "RELAY_COMPUTER_ACCESS", value: access, sensitive: false }],
  },
});

function install(answers: Record<string, unknown>) {
  const computerUse = vi.fn(async (action: string) => JSON.stringify(answers[action]));
  window.relayMachines = { snapshot: async () => "[]", computerUse };
  return computerUse;
}
const supported = (helper: unknown) => ({ supported: true, command: COMMAND, helper });
afterEach(() => {
  delete window.relayMachines;
});

function Section({ initial, onSave }: { initial?: McpServerConfig; onSave: (c: unknown) => void }) {
  const [config, setConfig] = useState(initial);
  return (
    <ComputerUseSection
      config={config}
      canEdit
      wrapControl={(control) => control}
      onSave={async (next) => {
        onSave(next);
        setConfig(next);
      }}
    />
  );
}

it("turns on asking first, then switches to full access and keeps it while off", async () => {
  install({ status: supported({ state: "ready" }) });
  const onSave = vi.fn();
  await using screen = await render(<Section onSave={onSave} />);
  const toggle = screen.getByRole("switch", { name: "Let agents use Mac apps" });
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  expect(onSave).toHaveBeenLastCalledWith(entry(true, "ask"));
  await expect.element(screen.getByText(/Claude asks before it uses an app/)).toBeVisible();
  await page.getByRole("combobox", { name: "Computer use access" }).click();
  await page.getByRole("option", { name: "Full access" }).click();
  expect(onSave).toHaveBeenLastCalledWith(entry(true, "full"));
  await expect.element(screen.getByText(/without asking/)).toBeVisible();
  await toggle.click();
  expect(onSave).toHaveBeenLastCalledWith(entry(false, "full"));
});

it("opens Peekaboo and says which permission is missing", async () => {
  const answers: Record<string, unknown> = {
    status: supported({ state: "closed" }),
    open: supported({ state: "permissions", missing: ["Screen Recording"] }),
  };
  const computerUse = install(answers);
  await using screen = await render(<Section initial={entry(true, "ask")} onSave={vi.fn()} />);
  await screen.getByRole("button", { name: "Open Peekaboo" }).click();
  expect(computerUse).toHaveBeenCalledWith("open");
  await expect.element(screen.getByText(/Permissions window: Screen Recording/)).toBeVisible();
  answers.status = supported({ state: "ready" });
  await expect
    .element(screen.getByText("Running. Quit it to stop computer use."), { timeout: 8_000 })
    .toBeVisible();
});

it("installs Peekaboo, and says why when it can't", async () => {
  const missing = supported({ state: "missing", part: "command" });
  const failed = { ...missing, install: { state: "failed", message: "GitHub answered 503." } };
  const answers: Record<string, unknown> = { status: missing, install: failed };
  const computerUse = install(answers);
  await using screen = await render(<Section initial={entry(true, "ask")} onSave={vi.fn()} />);
  const button = screen.getByRole("button", { name: "Install", exact: true });
  await button.click();
  answers.status = failed;
  expect(computerUse).toHaveBeenCalledWith("install");
  await expect
    .element(screen.getByText("Couldn't install Peekaboo. GitHub answered 503."))
    .toBeVisible();
  answers.status = answers.install = supported({
    state: "permissions",
    missing: ["Accessibility"],
  });
  await button.click();
  await expect.element(screen.getByText(/Permissions window: Accessibility/)).toBeVisible();
});

it("shows an install that is still running", async () => {
  install({
    status: { ...supported({ state: "missing", part: "app" }), install: { state: "running" } },
  });
  await using screen = await render(<Section initial={entry(true, "ask")} onSave={vi.fn()} />);
  await expect.element(screen.getByRole("button", { name: /Installing…/ })).toBeDisabled();
});

it("is not shown where Relay can't use apps", async () => {
  const computerUse = install({ status: { supported: false } });
  await using screen = await render(<Section onSave={vi.fn()} />);
  await expect.poll(() => computerUse.mock.calls.length).toBeGreaterThan(0);
  expect(screen.getByRole("switch").elements()).toHaveLength(0);
});
