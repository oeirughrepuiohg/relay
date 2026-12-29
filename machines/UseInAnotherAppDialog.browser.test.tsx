import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({ mint: vi.fn() }));
const linked = {
  environmentId: "studio",
  label: "Studio",
  displayUrl: "https://studio.ts.net:8444/",
  serverConfig: null,
};
vi.mock("../settings/useAccessEnvironment", () => ({
  useAccessEnvironment: () => ({ candidates: [linked], environment: linked, label: "Studio" }),
}));
vi.mock("~/state/environments", async (original) => ({
  ...(await original<object>()),
  usePrimaryEnvironmentId: () => "this-computer",
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
  useEnvironmentSessionState: () => ({ data: {} }),
}));
vi.mock("@t3tools/contracts/auth", async (original) => ({
  ...(await original<object>()),
  sessionGrantsScope: () => true,
}));
vi.mock("~/state/managedPolicy", async (original) => ({
  ...(await original<object>()),
  useManagedPolicy: () => null,
}));
vi.mock("~/state/query", async (original) => ({
  ...(await original<object>()),
  useEnvironmentQuery: () => ({ data: null, error: null }),
}));
vi.mock("~/state/peerPairingCode", () => ({ mintMcpApprovalCodeOn: mocks.mint }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useNavigate: () => vi.fn(),
}));

import { UseInAnotherAppDialog } from "./UseInAnotherAppDialog";

afterEach(() => {
  delete window.relayMachines;
});

it("connects an app to a linked computer with a code from that computer", async () => {
  const cloudAgents = vi.fn(async () =>
    JSON.stringify({ state: "on", mcpUrl: "https://studio.ts.net/mcp" }),
  );
  window.relayMachines = { snapshot: async () => "[]", cloudAgents };
  mocks.mint.mockResolvedValue(
    Result.succeed({
      credential: "SUPERVISED-ABCDEFGHJKLM",
      expiresAt: DateTime.makeUnsafe(Date.now() + 300_000),
    }),
  );
  await render(<UseInAnotherAppDialog requested={"studio" as EnvironmentId} />);
  await page.getByText("ChatGPT").click();
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: "Next" }).click();
  await expect.element(page.getByText("https://studio.ts.net/mcp")).toBeVisible();
  await page.getByRole("button", { name: "Get code" }).click();
  await expect.element(page.getByText("SUPERVISED-ABCDEFGHJKLM")).toBeVisible();
  expect(mocks.mint.mock.calls).toEqual([["studio", "approval-required"]]);
  expect(cloudAgents.mock.calls).toEqual([["find:https://studio.ts.net:8444/"]]);
});
