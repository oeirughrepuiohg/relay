import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import { useGT } from "gt-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export const COMPUTER_USE_SERVER = "relay-computer";
const ACCESS_VARIABLE = "RELAY_COMPUTER_ACCESS";

/** Mirrors `ComputerUseStatus` in the desktop's computerUse.ts. */
type Helper =
  | { readonly state: "missing"; readonly part: "command" | "app" }
  | { readonly state: "closed" }
  | { readonly state: "permissions"; readonly missing: readonly string[] }
  | { readonly state: "ready" };
type Status =
  | { readonly supported: false }
  | {
      readonly supported: true;
      readonly command: string;
      readonly helper: Helper;
      readonly install?: Install;
    };
type Install =
  | { readonly state: "running" }
  | { readonly state: "failed"; readonly message: string };
type Action = "status" | "open" | "install";
type Access = "ask" | "full";

const accessOf = (config: McpServerConfig | undefined): Access =>
  config?.transport.type === "stdio" &&
  config.transport.env.some(({ name, value }) => name === ACCESS_VARIABLE && value === "full")
    ? "full"
    : "ask";

function useComputerUse(watch: boolean) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = useCallback(async (action: Action) => {
    try {
      const answer = await window.relayMachines?.computerUse?.(action);
      setStatus(answer === undefined ? { supported: false } : (JSON.parse(answer) as Status));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);
  useEffect(() => {
    queueMicrotask(() => void act("status"));
  }, [act]);
  // The person is off installing, opening or allowing Peekaboo; notice when they finish or quit it.
  useEffect(() => {
    if (!watch) return;
    const interval = window.setInterval(() => void act("status"), 4_000);
    return () => window.clearInterval(interval);
  }, [watch, act]);
  return { status, error, act };
}

/** Settings → Tools, on the Mac Relay runs on: the switch behind the `relay-computer` MCP server. */
export function ComputerUseSection({
  config,
  canEdit,
  wrapControl,
  onSave,
}: {
  readonly config: McpServerConfig | undefined;
  readonly canEdit: boolean;
  /** Explains a control that can't be changed. */
  readonly wrapControl: (control: ReactNode) => ReactNode;
  readonly onSave: (config: McpServerConfig) => Promise<unknown>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const on = config?.enabled === true;
  const access = accessOf(config);
  const { status, error, act } = useComputerUse(on);
  const [saving, setSaving] = useState(false);
  if (status?.supported !== true) return null;
  const save = async (enabled: boolean, nextAccess: Access) => {
    setSaving(true);
    try {
      await onSave({
        enabled,
        transport: {
          type: "stdio",
          command: status.command,
          args: [],
          env: [{ name: ACCESS_VARIABLE, value: nextAccess, sensitive: false }],
        },
      });
    } finally {
      setSaving(false);
    }
  };
  const disabled = !canEdit || saving;
  const accessLabels = { ask: gt`Ask first`, full: gt`Full access` };
  return (
    <SettingsSection {...setting("computer-use")}>
      <SettingsRow
        title={gt`Let agents use Mac apps`}
        description={gt`Terminals, code editors, browsers, password managers, Finder, System Settings and T3 Code stay off limits. Changes apply to new threads.`}
        control={wrapControl(
          <Switch
            aria-label={gt`Let agents use Mac apps`}
            checked={on}
            disabled={disabled}
            onCheckedChange={(checked) => void save(checked, access)}
          />,
        )}
      />
      {on ? (
        <>
          <SettingsRow
            title={gt`Access`}
            description={
              access === "full"
                ? gt`Any agent can use your apps, pointer and keyboard without asking.`
                : gt`Claude asks before it uses an app, and again before it takes over your screen. Other agents can't use apps.`
            }
            control={wrapControl(
              <div className="w-full sm:w-40">
                <Select
                  value={access}
                  disabled={disabled}
                  onValueChange={(value) => {
                    if (value === "ask" || value === "full") void save(true, value);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full min-w-0"
                    aria-label={gt`Computer use access`}
                  >
                    <SelectValue>{accessLabels[access]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="ask">{accessLabels.ask}</SelectItem>
                    <SelectItem value="full">{accessLabels.full}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>,
            )}
          />
          <PeekabooRow helper={status.helper} install={status.install} error={error} act={act} />
        </>
      ) : null}
    </SettingsSection>
  );
}

function PeekabooRow({
  helper,
  install,
  error,
  act,
}: {
  readonly helper: Helper;
  readonly install: Install | undefined;
  readonly error: string | null;
  readonly act: (action: Action) => Promise<void>;
}) {
  const gt = useGT();
  const [acting, setActing] = useState(false);
  const missing = helper.state === "missing";
  // Still true after leaving Settings and coming back, which `acting` isn't.
  const installing = install?.state === "running";
  const busy = acting || installing;
  const problem =
    error ??
    (missing && install?.state === "failed"
      ? gt`Couldn't install Peekaboo. ${{ reason: install.message }}`
      : null);
  const description = () => {
    switch (helper.state) {
      case "ready":
        return gt`Running. Quit it to stop computer use.`;
      case "closed":
        return gt`Not running. Computer use needs it open.`;
      case "permissions":
        return gt`Allow this in Peekaboo's Permissions window: ${{ permissions: helper.missing.join(", ") }}.`;
      case "missing":
        return gt`A free app that sees and clicks for the agent. Relay downloads it from GitHub.`;
    }
  };
  return (
    <SettingsRow
      title="Peekaboo"
      description={
        <>
          <span role="status">{description()}</span>
          {problem === null ? null : (
            <span role="alert" className="block text-destructive">
              {problem}
            </span>
          )}
        </>
      }
      control={
        helper.state === "ready" && !installing ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setActing(true);
              void act(missing ? "install" : "open").finally(() => setActing(false));
            }}
          >
            {busy ? <Spinner size="sm" tone="muted" /> : null}
            {installing || (missing && acting)
              ? gt`Installing…`
              : missing
                ? gt`Install`
                : gt`Open Peekaboo`}
          </Button>
        )
      }
    />
  );
}
