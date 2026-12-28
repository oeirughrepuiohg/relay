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
  | { readonly state: "ports-taken" }
  | { readonly state: "on"; readonly mcpUrl: string; readonly standardPort: boolean }
  | { readonly state: "error"; readonly message: string };
type Action = "status" | "on" | "off" | "allow";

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

export function useCloudAgents() {
  const [status, setStatus] = useState<Status | null>(null);
  const [pending, setPending] = useState(false);
  const act = useCallback(async (action: Action) => {
    if (action !== "status") setPending(true);
    const next = await request(action);
    setStatus(next);
    if (action !== "status") setPending(false);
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
  return { status, pending, act };
}

type CloudAgents = ReturnType<typeof useCloudAgents>;

const openLink = (url: string) => void readLocalApi()?.shell.openExternal(url);

/** What stands between this computer and a public address, with the one button that fixes it. */
export function CloudAgentsGate({
  name,
  cloudAgents: { status, pending, act },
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
            gt`This computer asks for your password once. After that, your user account can change Tailscale settings without it.`,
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
    case "ports-taken":
      return (
        <Message
          title={gt`No free Tailscale port`}
          lines={[
            gt`Ports 443, 8443 and 10000 already serve something else. Relay won't make those public. Free one, then try again.`,
          ]}
        >
          <Button variant="outline" onClick={() => void act("status")}>
            <T>Try again</T>
          </Button>
        </Message>
      );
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

export function NonStandardPortNote() {
  return (
    <p className="text-xs text-muted-foreground">
      <T>
        Port 443 is in use on this computer, so this address has a different port. Claude may not
        accept it. If it doesn't, move Tailscale HTTPS to another port, then turn cloud apps off and
        on.
      </T>
    </p>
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
