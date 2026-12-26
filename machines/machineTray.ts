import { app, Menu, nativeImage, Tray } from "electron";
import { machineSnapshot } from "../ipc/methods/machineFeed.ts";

let tray: Tray | undefined;

export function hasMachineTray() {
  return tray !== undefined;
}

export function startMachineTray(iconPath: string, show: () => void) {
  let stopped = false;
  async function refresh() {
    const fleet = await machineSnapshot();
    if (stopped) return;
    if (fleet === null) {
      tray?.destroy();
      tray = undefined;
      return;
    }
    if (!tray) {
      const icon = nativeImage.createFromPath(iconPath);
      if (icon.isEmpty()) return;
      const size = process.platform === "darwin" ? 18 : 24;
      tray = new Tray(icon.resize({ width: size, height: size, quality: "best" }));
      if (process.platform !== "darwin") tray.on("click", show);
    }
    const machines = fleet === "offline" ? [] : fleet;
    const alerts = machines
      .flatMap((m) => m.alerts.map((a) => ({ name: m.name, ...a })))
      .sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"));
    const summary =
      fleet === "offline"
        ? "Machines unavailable"
        : machines.filter((m) => m.online).length +
          "/" +
          machines.length +
          " online · " +
          alerts.length +
          (alerts.length === 1 ? " alert" : " alerts");
    tray.setToolTip("Relay — " + summary);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Relay", click: show },
        { type: "separator" },
        { label: summary, enabled: false },
        ...alerts.map((a) => ({
          label: (a.name + " — " + a.message).replaceAll("&", "&&"),
          enabled: false,
        })),
        { type: "separator" },
        { label: "Quit Relay", click: () => app.quit() },
      ]),
    );
  }
  const tick = () => void refresh().catch((error) => console.warn("Relay tray unavailable", error));
  tick();
  const timer = setInterval(tick, 60000);
  return () => {
    stopped = true;
    clearInterval(timer);
    tray?.destroy();
    tray = undefined;
  };
}
