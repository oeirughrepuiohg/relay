<p align="center">
  <a href="https://github.com/oeirughrepuiohg/relay">
    <img src="./icons/192.png" width="80" height="80" alt="Relay logo" />
  </a>
</p>

<h1 align="center">Relay</h1>

Unofficial desktop fork of [T3 Code](https://github.com/pingdotgg/t3code). Independent of T3 Tools, Inc. and neither endorsed nor maintained by them.

Relay adds expandable edit cards, checkpoint previews, activity details and sidebar change counts. The source is distributed as a patch against the exact upstream Git commit in `upstream`. The desktop workflow checks out that source, applies `relay.patch`, runs `brand.py` and builds Electron packages from source. See the workflow for build commands and tool versions.

[Download nightly builds](https://github.com/oeirughrepuiohg/relay/releases) for Linux x86-64 and macOS Apple Silicon. Linux uses an AppImage. Keep it writable and select the nightly channel. The Mac build is ad-hoc signed without Apple notarization. Install updates manually. Existing upstream configuration and protocol names may be shared. Quit other desktop instances before starting Relay.

The source is MIT licensed. See LICENSE for upstream attribution.
