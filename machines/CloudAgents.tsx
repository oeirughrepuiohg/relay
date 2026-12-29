import { T, useGT } from "gt-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import { readLocalApi } from "~/localApi";
import { SettingsRow } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";

/** Mirrors `CloudAgentsStatus` in the desktop's cloudAgents.ts. */
type Status =
  | { readonly state: "off" }
  | { readonly state: "needs-tailscale"; readonly reason: "missing" | "stopped" }
  | { readonly state: "needs-permission" }
  | { readonly state: "needs-approval"; readonly url: string }
  | { readonly state: "port-taken"; readonly moveTo: number | null }
  | { readonly state: "on"; readonly mcpUrl: string }
  | { readonly state: "error"; readonly message: string };
type Action = "status" | "on" | "off" | "allow" | "move" | `find:${string}`;

export const hasCloudAgents = () =>
  typeof window !== "undefined" && typeof window.relayMachines?.cloudAgents === "function";

const request = async (action: Action): Promise<Status> => {
  try {
    const answer = await window.relayMachines?.cloudAgents?.(action);
    return answer === undefined ? { state: "off" } : (JSON.parse(answer) as Status);
  } catch (error) {
    return { state: "error", message: error instanceof Error ? error.message : String(error) };
  }
};

async function moveRelay(port: number) {
  if (window.desktopBridge === undefined) throw new Error("Open Relay on this computer.");
  await window.desktopBridge.setTailscaleServeEnabled({ enabled: true, port });
}

export function useCloudAgents() {
  const [status, setStatus] = useState<Status | null>(null);
  const [pending, setPending] = useState(false);
  const act = useCallback(async (action: Action) => {
    if (action !== "status") setPending(true);
    const next = await request(action);
    setStatus(next);
    if (action !== "status") setPending(false);
  }, []);
  /** Moves Relay's own private address off the port cloud apps need. Relay restarts. */
  const move = useCallback(async (port: number) => {
    setPending(true);
    const next = await request("move");
    if (next.state !== "port-taken") {
      setStatus(next);
      setPending(false);
      return;
    }
    try {
      await moveRelay(port);
    } catch (error) {
      await request("off");
      setStatus({
        state: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      setPending(false);
    }
  }, []);
  useEffect(() => {
    queueMicrotask(() => void act("status"));
  }, [act]);
  // The person is off approving in a browser or opening Tailscale; notice when they finish.
  const waiting = status?.state === "needs-approval" || status?.state === "needs-tailscale";
  useEffect(() => {
    if (!waiting || pending) return;
    const interval = window.setInterval(() => void act("status"), 4_000);
    return () => window.clearInterval(interval);
  }, [waiting, pending, act]);
  return { status, pending, act, move };
}

type CloudAgents = ReturnType<typeof useCloudAgents>;

const openLink = (url: string) => void readLocalApi()?.shell.openExternal(url);

/** What stands between this computer and a public address, with the one button that fixes it. */
export function CloudAgentsGate({
  name,
  cloudAgents: { status, pending, act, move },
}: {
  readonly name: string;
  readonly cloudAgents: CloudAgents;
}) {
  const gt = useGT();
  if (status === null) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner size="sm" tone="muted" />
        <T>Checking Tailscale…</T>
      </p>
    );
  }
  switch (status.state) {
    case "on":
      return null;
    case "off":
      return (
        <Message
          title={gt`Let cloud apps reach ${{ computer: name }}?`}
          lines={[
            gt`Apps like Claude run in the cloud, so this computer needs a public address. Tailscale provides it.`,
            gt`Only the agent sign-in and tools are public, and each app needs a code from you.`,
          ]}
        >
          <Button disabled={pending} onClick={() => void act("on")}>
            {pending ? gt`Turning on…` : gt`Turn on`}
          </Button>
        </Message>
      );
    case "needs-tailscale":
      return (
        <Message
          title={status.reason === "missing" ? gt`Install Tailscale` : gt`Connect Tailscale`}
          lines={[
            status.reason === "missing"
              ? gt`Install Tailscale and sign in. This continues by itself.`
              : gt`Open Tailscale and connect. This continues by itself.`,
          ]}
        >
          {status.reason === "missing" ? (
            <Button onClick={() => openLink("https://tailscale.com/download")}>
              <T>Get Tailscale</T>
            </Button>
          ) : null}
        </Message>
      );
    case "needs-permission":
      return (
        <Message
          title={gt`Let Relay manage Tailscale`}
          lines={[
            gt`This computer asks for your password once. After that, your user account can change Tailscale settings without it, and so can anything it runs, including coding agents with full access.`,
            gt`To undo it later, run: sudo tailscale set --operator=`,
          ]}
        >
          <Button disabled={pending} onClick={() => void act("allow")}>
            {pending ? gt`Waiting for your password…` : gt`Allow`}
          </Button>
        </Message>
      );
    case "needs-approval":
      return (
        <Message
          title={gt`Allow public addresses in Tailscale`}
          lines={[
            gt`This is a one-time step for a Tailscale admin. This continues by itself once it's allowed.`,
          ]}
        >
          <Button onClick={() => openLink(status.url)}>
            <T>Open Tailscale</T>
          </Button>
        </Message>
      );
    case "port-taken": {
      const { moveTo } = status;
      return moveTo === null ? (
        <Message
          title={gt`Port 443 is in use`}
          lines={[
            gt`Cloud apps need Tailscale's port 443, and something else on this computer uses it. Move that to another port, then try again.`,
          ]}
        >
          <Button variant="outline" disabled={pending} onClick={() => void act("on")}>
            <T>Try again</T>
          </Button>
        </Message>
      ) : (
        <Message
          title={gt`Move Relay's private address?`}
          lines={[
            gt`Cloud apps need port 443, which Relay's own Tailscale address uses. It can move to port ${{ port: moveTo }} and stay private.`,
            gt`Relay restarts, which interrupts running sessions. Devices that use the old address need the new one.`,
          ]}
        >
          <Button disabled={pending} onClick={() => void move(moveTo)}>
            {pending ? gt`Restarting…` : gt`Move and restart`}
          </Button>
        </Message>
      );
    }
    case "error":
      return (
        <Message title={gt`Couldn't turn on the public address`} lines={[status.message]}>
          <Button variant="outline" disabled={pending} onClick={() => void act("on")}>
            <T>Try again</T>
          </Button>
        </Message>
      );
  }
}

function Message({
  title,
  lines,
  children,
}: {
  readonly title: string;
  readonly lines: readonly string[];
  readonly children?: ReactNode;
}) {
  return (
    <section className="space-y-3">
      <h3 className="text-base font-medium">{title}</h3>
      <div className="space-y-1 text-sm text-muted-foreground">
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      {children}
    </section>
  );
}

/** The public address of a linked computer, found through this computer's Tailscale. */
export function useLinkedCloudAgents(address: string | null) {
  const [status, setStatus] = useState<Status | null>(null);
  const check = useCallback(async () => {
    setStatus(null);
    setStatus(address === null ? { state: "off" } : await request(`find:${address}`));
  }, [address]);
  useEffect(() => {
    queueMicrotask(() => void check());
  }, [check]);
  return { status, check };
}

export function LinkedCloudAgentsGate({
  name,
  linked: { status, check },
}: {
  readonly name: string;
  readonly linked: ReturnType<typeof useLinkedCloudAgents>;
}) {
  const gt = useGT();
  if (status === null) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner size="sm" tone="muted" />
        {gt`Looking for ${{ computer: name }}'s public address…`}
      </p>
    );
  }
  if (status.state === "on") return null;
  const retry = (
    <Button variant="outline" onClick={() => void check()}>
      <T>Try again</T>
    </Button>
  );
  return status.state === "needs-tailscale" ? (
    <Message
      title={gt`Connect Tailscale`}
      lines={[gt`This computer finds ${{ computer: name }}'s public address through Tailscale.`]}
    >
      {retry}
    </Message>
  ) : status.state === "error" ? (
    <Message title={gt`Couldn't check the public address`} lines={[status.message]}>
      {retry}
    </Message>
  ) : (
    <Message
      title={gt`No public address found for ${{ computer: name }}`}
      lines={[
        gt`On that computer, turn on Cloud apps in Settings → Machines. If it has no Relay app, run the Cloud apps service from Relay's README there.`,
        gt`Both computers need to be on the same Tailscale network.`,
      ]}
    >
      {retry}
    </Message>
  );
}

export function CloudAgentsRow({ onConnect }: { readonly onConnect: () => void }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { status, pending, act } = useCloudAgents();
  if (!hasCloudAgents()) return null;
  const on = status !== null && status.state !== "off";
  return (
    <SettingsRow
      {...setting("cloud-agents")}
      description={
        status?.state === "on"
          ? gt`Apps you approve can reach this computer at ${{ url: status.mcpUrl }} while Relay is open.`
          : on
            ? gt`Setup isn't finished.`
            : gt`Let apps like Claude see and message your sessions from the cloud.`
      }
      control={
        <div className="flex items-center gap-2">
          {on ? (
            <Button size="sm" variant="outline" onClick={onConnect}>
              {status.state === "on" ? gt`Connect an app` : gt`Finish setup`}
            </Button>
          ) : null}
          <Switch
            aria-label={gt`Cloud apps`}
            checked={on}
            disabled={status === null || pending}
            onCheckedChange={(checked) => {
              void act(checked ? "on" : "off").then(() => {
                if (checked) onConnect();
              });
            }}
          />
        </div>
      }
    />
  );
}
