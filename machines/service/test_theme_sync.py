"""Unit tests for relay_machines.theme_sync."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from relay_machines.theme_sync import (
    ThemeSyncConflictError,
    ThemeSyncStore,
    ThemeSyncValidationError,
)


def sample_state(theme: str = "grove", custom: list | None = None) -> dict:
    return {
        "theme": theme,
        "appearanceMode": "system",
        "themeHalves": {"light": "grove", "dark": "ocean"},
        "customThemes": custom
        if custom is not None
        else [
            {
                "id": "my-theme",
                "label": "My Theme",
                "appearance": "dark",
                "colors": {"canvas": "#111111", "accent": "#44aa88"},
            }
        ],
    }


class ThemeSyncStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = ThemeSyncStore(Path(self.tmp.name))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_starts_disabled_and_empty(self) -> None:
        rec = self.store.get()
        self.assertFalse(rec["enabled"])
        self.assertEqual(rec["devices"], {})
        self.assertEqual(rec["revision"], 0)
        self.assertIsNone(rec["state"])

    def test_refuses_state_write_when_global_disabled(self) -> None:
        with self.assertRaises(ThemeSyncConflictError) as ctx:
            self.store.put(sample_state(), updated_by="mac-studio")
        self.assertFalse(ctx.exception.current["enabled"])
        self.assertEqual(ctx.exception.current["revision"], 0)

    def test_global_and_per_device_toggles_enforced(self) -> None:
        cfg = self.store.update_config({"enabled": True, "devices": {"Laptop": False}})
        self.assertTrue(cfg["enabled"])
        self.assertEqual(cfg["devices"], {"laptop": False})
        self.assertEqual(cfg["config_revision"], 1)

        # Disabled device cannot write state.
        with self.assertRaises(ThemeSyncConflictError):
            self.store.put(sample_state("ember"), updated_by="laptop")

        # Enabled device writes cleanly.
        rev1 = self.store.put(sample_state("grove"), updated_by="mac-studio", expected_revision=0)
        self.assertEqual(rev1["revision"], 1)
        self.assertEqual(rev1["updated_by"], "mac-studio")

        # Identical state write is idempotent and does not bump revision.
        same = self.store.put(sample_state("grove"), updated_by="mac-studio")
        self.assertEqual(same["revision"], 1)

        # Stale expected_revision conflicts with latest record.
        with self.assertRaises(ThemeSyncConflictError) as ctx:
            self.store.put(sample_state("iris"), updated_by="mac-studio", expected_revision=0)
        self.assertEqual(ctx.exception.current["revision"], 1)

        # Re-enabling laptop allows it to push.
        self.store.update_config({"devices": {"laptop": True}})
        rev2 = self.store.put(sample_state("iris"), updated_by="laptop", expected_revision=1)
        self.assertEqual(rev2["revision"], 2)
        self.assertEqual(rev2["updated_by"], "laptop")

        # Disabling globally preserves per-device map and blocks writes.
        off = self.store.update_config({"enabled": False})
        self.assertFalse(off["enabled"])
        self.assertEqual(off["devices"], {"laptop": True})
        with self.assertRaises(ThemeSyncConflictError):
            self.store.put(sample_state("ocean"), updated_by="mac-studio")

        # Reloading from disk preserves persisted record.
        reloaded = ThemeSyncStore(Path(self.tmp.name)).get()
        self.assertEqual(reloaded["revision"], 2)
        self.assertEqual(reloaded["state"]["theme"], "iris")
        self.assertFalse(reloaded["enabled"])
        self.assertEqual(reloaded["devices"], {"laptop": True})

    def test_validation_rejects_bad_payloads(self) -> None:
        self.store.update_config({"enabled": True})
        with self.assertRaises(ThemeSyncValidationError):
            self.store.put({"theme": "", "appearanceMode": "system", "themeHalves": None, "customThemes": []}, "mac")
        with self.assertRaises(ThemeSyncValidationError):
            self.store.put({"theme": "grove", "appearanceMode": "neon", "themeHalves": None, "customThemes": []}, "mac")
        with self.assertRaises(ThemeSyncValidationError):
            self.store.put(sample_state(), "mac", expected_revision=-1)
        with self.assertRaises(ThemeSyncValidationError):
            self.store.update_config({"enabled": "yes"})
        with self.assertRaises(ThemeSyncValidationError):
            self.store.update_config({})


if __name__ == "__main__":
    unittest.main()
