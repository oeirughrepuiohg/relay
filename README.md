<p align="center">
  <a href="https://github.com/oeirughrepuiohg/relay">
    <img src="./icons/192.png" width="80" height="80" alt="Relay logo" />
  </a>
</p>

<h1 align="center">Relay</h1>

Unofficial desktop fork of [T3 Code](https://github.com/pingdotgg/t3code). Independent of T3 Tools, Inc. and neither endorsed nor maintained by them.

Relay adds expandable edit cards, checkpoint previews, activity details and sidebar change counts. The source is distributed as a patch against the exact upstream Git commit in `upstream`. The desktop workflow checks out that source, applies `relay.patch`, runs `brand.py` and builds Electron packages from source. See the workflow for build commands and tool versions.

## Downloads

Relay can be built from source for the same desktop platforms as [T3 Code](https://github.com/pingdotgg/t3code). See [nightly releases](https://github.com/oeirughrepuiohg/relay/releases) for the prebuilt packages currently available.

Quit other desktop instances before starting Relay. They may share settings and URL handlers.

- **AppImage** — Keep the file writable and select the nightly update channel.
- **macOS** — The current build is ad-hoc signed and hasn’t been notarized by Apple. Install updates manually.

Mac builds after nightly 6833 use the same macOS Keychain storage name as T3 Code to read the shared connection catalog. macOS may ask you to allow Relay to access **t3code Safe Storage**. If you decline, your saved environments may appear missing. Quit Relay before adding connections if you want to keep the existing catalog.

The source is MIT licensed. See LICENSE for upstream attribution.
