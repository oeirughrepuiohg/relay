import {
  accessSettingPresence,
  type AccessSettingsEnvironment,
} from "@t3tools/client-runtime/access-settings";
import { permissionsSummary } from "@t3tools/client-runtime/access-matrix";
import { T, useGT, useMessages } from "gt-react";

import { Button } from "../ui/button";
import { ACCESS_SETTINGS_SECTION_ID, AccessSwitch, SEARCH_IDS } from "./AccessSettingsSection";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** What is left of upstream's access settings in a build without T3 Connect. */
export function SharingSettings({
  settings,
  onShowPermissions,
}: {
  readonly settings: ReadonlyArray<AccessSettingsEnvironment>;
  readonly onShowPermissions: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const summary = permissionsSummary(settings.map(({ environment }) => environment));
  const previewPresence = accessSettingPresence("preview", settings);
  return (
    <FoldedSettingsSection
      embedded
      id={ACCESS_SETTINGS_SECTION_ID}
      title={gt`Sharing`}
      summary={gt`Preview tunnel and permissions`}
    >
      {previewPresence !== "hidden" ? (
        <AccessSwitch
          id="preview"
          title={setting(SEARCH_IDS.preview).title}
          description={
            previewPresence === "checking"
              ? gt`Checking…`
              : gt`Allow other devices to open local servers on all connected machines that permit this change.`
          }
          settings={settings}
          extraControl={
            <Button size="xs" variant="ghost-muted" onClick={onShowPermissions}>
              <T>Permissions</T>
            </Button>
          }
        />
      ) : (
        <SettingsRow
          title={gt`Your permissions`}
          description={summary === null ? gt`Checking…` : m(summary)}
          control={
            <Button size="xs" variant="outline" onClick={onShowPermissions}>
              <T>Show</T>
            </Button>
          }
        />
      )}
    </FoldedSettingsSection>
  );
}
