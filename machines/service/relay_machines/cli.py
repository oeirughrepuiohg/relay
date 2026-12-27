"""CLI entry point for the Relay Machines hub and cross-platform service installer."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from . import service_ctl


def _print(data: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(data))
        return
    for key, value in data.items():
        if isinstance(value, dict):
            print(f"{key}: {json.dumps(value)}")
        else:
            print(f"{key}: {value}")


def main(argv: list[str] | None = None) -> None:
    args_in = list(sys.argv[1:] if argv is None else argv)
    # Backwards compatibility: `python -m relay_machines` with no subcommand runs `serve`.
    if not args_in or args_in[0].startswith("-"):
        args_in = ["serve", *args_in]

    parser = argparse.ArgumentParser(
        prog="relay-machines",
        description="Relay Machines hub — Tailscale alerts, health readings, theme sync, and MCP registry.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_serve = sub.add_parser("serve", help="Run the hub in the foreground")
    p_serve.add_argument("--host", default=None, help="Bind IP/host (defaults to Tailscale IP)")
    p_serve.add_argument("--port", type=int, default=None, help="Port (default 8765 or HUB_PORT)")
    p_serve.add_argument("--data-dir", default=None, help="Directory for devices.json, reports, and theme sync")
    p_serve.add_argument("--ntfy-url", default=None, help="Optional ntfy push notification URL")

    p_install = sub.add_parser("install", help="Install and start the hub as a native background service")
    p_install.add_argument("--host", default=None, help="Bind IP/host (defaults to auto-detected Tailscale IP)")
    p_install.add_argument("--port", type=int, default=8765, help="Port (default 8765)")
    p_install.add_argument("--data-dir", default=None, help="Data directory")
    p_install.add_argument("--ntfy-url", default=None, help="Optional ntfy push notification URL")
    p_install.add_argument("--json", action="store_true", help="Output JSON")

    for name, help_text in (
        ("start", "Start the installed hub background service"),
        ("stop", "Stop the installed hub background service"),
        ("uninstall", "Stop and remove the hub background service"),
        ("status", "Show hub service and Tailscale status"),
    ):
        p = sub.add_parser(name, help=help_text)
        p.add_argument("--data-dir", default=None, help="Data directory")
        p.add_argument("--json", action="store_true", help="Output JSON")

    p_rep = sub.add_parser("install-reporter", help="Install scheduled health reporting to a hub")
    p_rep.add_argument("--hub", required=True, help="Hub URL (e.g. http://monitor:8765)")
    p_rep.add_argument("--data-dir", default=None, help="Data directory")
    p_rep.add_argument("--json", action="store_true", help="Output JSON")

    p_unrep = sub.add_parser("uninstall-reporter", help="Remove scheduled health reporting")
    p_unrep.add_argument("--data-dir", default=None, help="Data directory")
    p_unrep.add_argument("--json", action="store_true", help="Output JSON")

    p_update = sub.add_parser("update", help="Update the hub package to the latest release")
    p_update.add_argument("--ref", default=None, help="Optional git tag or branch ref (defaults to main)")
    p_update.add_argument("--data-dir", default=None, help="Data directory")
    p_update.add_argument("--json", action="store_true", help="Output JSON")

    parsed = parser.parse_args(args_in)
    data_dir = Path(parsed.data_dir).expanduser() if getattr(parsed, "data_dir", None) else None

    if parsed.command == "serve":
        if data_dir is not None:
            os.environ["RELAY_MACHINES_DATA_DIR"] = str(data_dir)
        if parsed.ntfy_url:
            os.environ["NTFY_URL"] = parsed.ntfy_url
        from . import hub

        hub.run(host=parsed.host, port=parsed.port)
        return

    try:
        if parsed.command == "install":
            result = service_ctl.install_hub(
                port=parsed.port,
                host=parsed.host,
                data_dir=data_dir,
                ntfy_url=parsed.ntfy_url,
            )
        elif parsed.command == "start":
            result = service_ctl.start_hub(data_dir=data_dir)
        elif parsed.command == "stop":
            result = service_ctl.stop_hub(data_dir=data_dir)
        elif parsed.command == "uninstall":
            result = service_ctl.uninstall_hub(data_dir=data_dir)
        elif parsed.command == "status":
            result = service_ctl.hub_status(data_dir=data_dir)
        elif parsed.command == "install-reporter":
            result = service_ctl.install_reporter(parsed.hub, data_dir=data_dir)
        elif parsed.command == "uninstall-reporter":
            result = service_ctl.uninstall_reporter(data_dir=data_dir)
        elif parsed.command == "update":
            from . import updater

            result = updater.perform_update(ref=parsed.ref)
            st = service_ctl.hub_status(data_dir=data_dir)
            if st.get("installed") and st.get("running"):
                service_ctl.stop_hub(data_dir=data_dir)
                service_ctl.start_hub(data_dir=data_dir)
                result["restarted"] = True
            else:
                result["restarting"] = False
        else:
            parser.error(f"unknown command: {parsed.command}")
            return
    except Exception as exc:  # noqa: BLE001
        if getattr(parsed, "json", False):
            print(json.dumps({"ok": False, "error": str(exc)}))
            sys.exit(1)
        sys.exit(f"relay-machines: {exc}")

    _print(result, getattr(parsed, "json", False))
    if parsed.command == "install" and not getattr(parsed, "json", False):
        if result.get("url"):
            print(f"\nHub ready at {result['url']}")
            print(f"In Relay, open Settings -> Machines -> Hub and connect (or click Scan tailnet).")
            if sys.platform.startswith("linux"):
                print("Tip: run `loginctl enable-linger $USER` so the hub stays running after logout.")


if __name__ == "__main__":
    main()
