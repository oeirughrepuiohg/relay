import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { makeComputerUse } from "./computerUse.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "relay's computer use "));
  await writeFile(
    join(dir, "server.mjs"),
    `console.log(JSON.stringify({ state: process.argv[2] === "--status" && process.env.ELECTRON_RUN_AS_NODE === "1" ? "ready" : "closed" }));`,
  );
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const make = (executable = process.execPath, platform = "darwin") =>
  makeComputerUse({
    platform,
    executable,
    server: join(dir, "server.mjs"),
    launcher: join(dir, "support", "launcher"),
    open: async () => undefined,
  });

it.skipIf(process.platform === "win32")("reports Peekaboo through the launcher", async () => {
  const launcher = join(dir, "support", "launcher");
  expect(await make().status()).toEqual({
    supported: true,
    command: launcher,
    helper: { state: "ready" },
  });
  expect((await stat(launcher)).mode & 0o111).not.toBe(0);
});

it.skipIf(process.platform === "win32")("follows Relay when it moves", async () => {
  const launcher = join(dir, "support", "launcher");
  await make().refresh();
  await expect(stat(launcher)).rejects.toThrow();
  await make().status();
  const moved = join(dir, "Relay");
  await writeFile(moved, "#!/bin/sh\necho moved\n");
  await chmod(moved, 0o755);
  await make(moved).refresh();
  expect(await readFile(launcher, "utf8")).toContain("Relay'");
});

it("is for Macs only", async () => {
  expect(await make(process.execPath, "linux").status()).toEqual({ supported: false });
});
