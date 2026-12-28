import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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

it.skipIf(process.platform !== "darwin")("installs only the exact Peekaboo files", async () => {
  // Reports what is missing, as the real server does.
  await writeFile(
    join(dir, "server.mjs"),
    `import { existsSync } from "node:fs";
const has = (file) => existsSync(new URL(file, import.meta.url));
console.log(JSON.stringify(!has("support/peekaboo/peekaboo") ? { state: "missing", part: "command" }
  : !has("apps/Peekaboo.app") ? { state: "missing", part: "app" } : { state: "ready" }));`,
  );
  await mkdir(join(dir, "source/tool"), { recursive: true });
  await mkdir(join(dir, "source/Peekaboo.app"));
  await writeFile(join(dir, "source/tool/peekaboo"), "tool");
  await writeFile(join(dir, "source/Peekaboo.app/file"), "app");
  const cwd = join(dir, "source");
  execFileSync("/usr/bin/tar", ["-czf", "tool.tar.gz", "tool"], { cwd });
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", "Peekaboo.app", "app.zip"], { cwd });
  const pinned = async (file: string) => ({
    file,
    sha256: createHash("sha256")
      .update(await readFile(join(cwd, file)))
      .digest("hex"),
  });
  const packages = { command: await pinned("tool.tar.gz"), app: await pinned("app.zip") };
  const opened: (readonly string[])[] = [];
  let tampered = true;
  const computerUse = makeComputerUse({
    platform: "darwin",
    server: join(dir, "server.mjs"),
    launcher: join(dir, "support", "launcher"),
    appFolders: [join(dir, "not-there"), join(dir, "apps")],
    packages,
    download: async (file) => (tampered ? Buffer.from("other") : readFile(join(cwd, file))),
    open: async (args) => opened.push(args),
  });

  expect(await computerUse.installHelper()).toMatchObject({
    helper: { state: "missing", part: "command" },
    install: { state: "failed", message: expect.stringContaining("not the file Relay expected") },
  });
  expect(await readdir(join(dir, "support"))).toEqual(["launcher"]);

  tampered = false;
  const result = await computerUse.installHelper();
  expect(result).toMatchObject({ helper: { state: "ready" } });
  expect(result).not.toHaveProperty("install");
  expect(await readdir(join(dir, "apps"))).toEqual(["Peekaboo.app"]);
  expect(opened).toEqual([[join(dir, "apps", "Peekaboo.app")]]);
});

it("is for Macs only", async () => {
  expect(await make(process.execPath, "linux").status()).toEqual({ supported: false });
});
