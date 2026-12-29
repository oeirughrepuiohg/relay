"""Unit tests for cross-platform tailnet lookup, file locking, reporter, and service_ctl."""

from __future__ import annotations

import io
import json
import os
import socket
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import report
from relay_machines import hub, service_ctl, tailnet, updater
from relay_machines._lock import file_lock


SAMPLE_TS_STATUS = {
    "BackendState": "Running",
    "User": {
        "101": {"LoginName": "Owner@Example.com"},
        "202": {"LoginName": "other@example.com"},
    },
    "Self": {
        "HostName": "Mac-Studio",
        "DNSName": "mac-studio.tail.example.",
        "UserID": 101,
        "TailscaleIPs": ["100.64.0.10", "fd7a:115c:a1e0::10"],
        "OS": "macOS",
        "Online": True,
    },
    "Peer": {
        "k1": {
            "HostName": "win-pc",
            "DNSName": "win-pc.tail.example.",
            "UserID": 101,
            "TailscaleIPs": ["100.64.0.11"],
            "OS": "windows",
            "Online": True,
        },
        "k2": {
            "HostName": "friend",
            "DNSName": "friend.tail.example.",
            "UserID": 202,
            "TailscaleIPs": ["100.64.0.99"],
            "OS": "linux",
            "Online": True,
        },
    },
}


class TailnetCrossPlatformTests(unittest.TestCase):
    def test_status_falls_back_to_cli_when_socket_unavailable(self) -> None:
        with (
            mock.patch.object(tailnet, "_localapi", side_effect=OSError("no unix socket")),
            mock.patch.object(tailnet, "_run_tailscale", return_value=json.dumps(SAMPLE_TS_STATUS)) as run_cli,
        ):
            st = tailnet.status()
            self.assertEqual(st["Self"]["HostName"], "Mac-Studio")
            run_cli.assert_called_once_with(["status", "--json"])

    def test_whois_falls_back_to_cli_whois_then_status(self) -> None:
        whois_json = json.dumps({
            "Node": {"ComputedName": "Win-PC", "Name": "win-pc.tail.example."},
            "UserProfile": {"LoginName": "Owner@Example.com"},
        })
        with (
            mock.patch.object(tailnet, "_localapi", side_effect=OSError("no socket")),
            mock.patch.object(tailnet, "_run_tailscale", return_value=whois_json) as run_cli,
        ):
            who = tailnet.whois("100.64.0.11")
            self.assertEqual(who, {"name": "win-pc", "login": "Owner@Example.com"})
            run_cli.assert_called_once_with(["whois", "--json", "100.64.0.11"])

        # When CLI whois also fails, match from status() peers/self.
        with (
            mock.patch.object(tailnet, "_localapi", side_effect=OSError("no socket")),
            mock.patch.object(tailnet, "_run_tailscale", return_value=None),
            mock.patch.object(tailnet, "status", return_value=SAMPLE_TS_STATUS),
        ):
            self.assertEqual(
                tailnet.whois("100.64.0.10"),
                {"name": "mac-studio", "login": "Owner@Example.com"},
            )
            self.assertEqual(
                tailnet.whois("100.64.0.11"),
                {"name": "win-pc", "login": "Owner@Example.com"},
            )
            self.assertIsNone(tailnet.whois("192.0.2.55"))

    def test_self_info_and_self_ip(self) -> None:
        with mock.patch.object(tailnet, "status", return_value=SAMPLE_TS_STATUS):
            info = tailnet.self_info()
            assert info is not None
            self.assertEqual(info["name"], "mac-studio")
            self.assertEqual(info["dns_name"], "mac-studio.tail.example")
            self.assertEqual(info["ipv4"], "100.64.0.10")
            self.assertEqual(info["login"], "owner@example.com")
            self.assertEqual(tailnet.self_ip(), "100.64.0.10")

        with mock.patch.object(tailnet, "status", return_value={"BackendState": "Stopped", "Self": {}}):
            self.assertIsNone(tailnet.self_info())
            self.assertIsNone(tailnet.self_ip())


class FileLockTests(unittest.TestCase):
    def test_file_lock_exclusive_and_shared(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lock_path = Path(tmp) / "test.lock"
            with file_lock(lock_path, exclusive=True):
                self.assertTrue(lock_path.exists())
            with file_lock(lock_path, exclusive=False):
                self.assertTrue(lock_path.exists())


class ServiceCtlRenderTests(unittest.TestCase):
    def test_renders_mac_linux_and_windows_service_definitions(self) -> None:
        py = Path("/opt/relay/venv/bin/python")
        dd = Path("/var/lib/relay-machines")

        plist = service_ctl.render_mac_hub_plist(py, dd, 8765, ntfy_url="https://ntfy.sh/test")
        self.assertEqual(plist["Label"], service_ctl.MAC_HUB_LABEL)
        self.assertEqual(plist["ProgramArguments"], [str(py), "-m", "relay_machines", "serve"])
        self.assertEqual(plist["EnvironmentVariables"]["HUB_PORT"], "8765")
        self.assertEqual(plist["EnvironmentVariables"]["NTFY_URL"], "https://ntfy.sh/test")
        self.assertTrue(plist["RunAtLoad"])
        self.assertTrue(plist["KeepAlive"])

        unit = service_ctl.render_linux_hub_unit(py, dd, 8765, host="100.64.0.10")
        self.assertIn("ExecStart=/opt/relay/venv/bin/python -m relay_machines serve", unit)
        self.assertIn('Environment="HUB_HOST=100.64.0.10"', unit)
        self.assertIn("WantedBy=default.target", unit)

        cmd = service_ctl.render_windows_hub_launcher(Path(r"C:\relay\python.exe"), Path(r"C:\relay\data"), 8765)
        self.assertIn('set "HUB_PORT=8765"', cmd)
        self.assertIn("-m relay_machines serve", cmd)

    def test_ephemeral_python_detection(self) -> None:
        self.assertTrue(service_ctl._is_ephemeral_python("/Users/me/.cache/uv/archive-v0/abc/bin/python"))
        self.assertTrue(service_ctl._is_ephemeral_python(r"C:\Users\me\AppData\Local\Temp\uv\python.exe"))
        self.assertFalse(service_ctl._is_ephemeral_python("/Users/me/Library/Application Support/relay-machines/venv/bin/python"))


class ReporterTests(unittest.TestCase):
    def test_collect_returns_expected_fields(self) -> None:
        snap = report.collect(full=False)
        self.assertEqual(snap["reporter_version"], report.VERSION)
        self.assertIsInstance(snap["hostname"], str)
        self.assertIsInstance(snap["disks"], list)
        self.assertIsInstance(snap["memory"], dict)
        self.assertIsInstance(snap["load"], list)
        self.assertIsInstance(snap["collected_at"], int)


class HubShutdownTests(unittest.TestCase):
    def test_restart_does_not_wait_for_open_connections(self) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        node = {"login": "owner@example.com", "name": "desk", "ips": ["127.0.0.1"]}
        with (
            tempfile.TemporaryDirectory() as data,
            mock.patch.dict(os.environ, {"RELAY_MACHINES_DB": f"{data}/devices.json", "HUB_SELF_REPORT": "0"}),
            mock.patch.object(hub, "_allowed_logins", return_value={"owner@example.com"}),
            mock.patch.object(hub, "_watchdog"),
            mock.patch.object(hub, "SHUTDOWN_GRACE_SECONDS", 1),
            mock.patch.object(hub.tailnet, "self_info", return_value={}),
            mock.patch.object(hub.tailnet, "whois", return_value=node),
            # Like the real one, it never returns. Otherwise the test starts a real hub.
            mock.patch.object(os, "execv", side_effect=SystemExit) as execv,
        ):
            server = threading.Thread(target=hub.run, args=("127.0.0.1", port), daemon=True)
            server.start()
            deadline = time.monotonic() + 10
            while True:
                try:
                    held = socket.create_connection(("127.0.0.1", port), timeout=1)
                    break
                except OSError:
                    self.assertLess(time.monotonic(), deadline, "hub did not start")
                    time.sleep(0.05)
            with held:
                # A request whose body never arrives stays in flight, like an agent's open stream.
                held.sendall(b"POST /report HTTP/1.1\r\nHost: hub\r\nContent-Length: 10\r\n\r\n")
                time.sleep(0.3)
                hub._schedule_server_restart(0)
                server.join(10)
                self.assertFalse(server.is_alive(), "hub is still waiting on the open connection")
            execv.assert_called_once()


class UpdaterTests(unittest.TestCase):
    def test_validate_ref_and_candidate_urls(self) -> None:
        self.assertEqual(
            updater.candidate_archive_urls(None),
            [("refs/heads/main", f"{updater.GITHUB_ARCHIVE_BASE}/refs/heads/main.tar.gz")],
        )
        self.assertEqual(
            updater.candidate_archive_urls("0.1.19-nightly.20261227.6851"),
            [
                (
                    "refs/tags/0.1.19-nightly.20261227.6851",
                    f"{updater.GITHUB_ARCHIVE_BASE}/refs/tags/0.1.19-nightly.20261227.6851.tar.gz",
                ),
                (
                    "refs/tags/v0.1.19-nightly.20261227.6851",
                    f"{updater.GITHUB_ARCHIVE_BASE}/refs/tags/v0.1.19-nightly.20261227.6851.tar.gz",
                ),
                ("refs/heads/main", f"{updater.GITHUB_ARCHIVE_BASE}/refs/heads/main.tar.gz"),
            ],
        )
        for bad in ("../etc", "refs/heads/main/../../x", "https://evil.test/x", "foo bar", "-bad"):
            with self.assertRaises(updater.UpdateError):
                updater.validate_ref(bad)

    def test_extract_service_subdir_filters_and_rejects_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            good_tar = tmp_path / "good.tar.gz"
            with tarfile.open(good_tar, "w:gz") as tf:
                for rel, content in (
                    ("relay-main/README.md", b"root readme"),
                    ("relay-main/machines/service/pyproject.toml", b'[project]\nname="relay-machines"\nversion="0.3.0"\n'),
                    ("relay-main/machines/service/relay_machines/hub.py", b"# hub\n"),
                ):
                    info = tarfile.TarInfo(rel)
                    info.size = len(content)
                    tf.addfile(info, io.BytesIO(content))
            extracted = updater.extract_service_subdir(good_tar, tmp_path / "out")
            self.assertTrue((extracted / "pyproject.toml").is_file())
            self.assertTrue((extracted / "relay_machines" / "hub.py").is_file())
            self.assertFalse((extracted / "README.md").exists())

            bad_tar = tmp_path / "bad.tar.gz"
            with tarfile.open(bad_tar, "w:gz") as tf:
                info = tarfile.TarInfo("relay-main/machines/service/../../escape.txt")
                info.size = 4
                tf.addfile(info, io.BytesIO(b"nope"))
            with self.assertRaises(updater.UpdateError):
                updater.extract_service_subdir(bad_tar, tmp_path / "out-bad")


if __name__ == "__main__":
    unittest.main()
