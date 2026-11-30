# WindowKeeper

A Chrome Extension + macOS Native Messaging bridge that keeps a crash-proof live inventory of your Chrome windows (including tabs, pinned tabs, Tab Groups, and real macOS **Window → Name Window…** titles) and lets you recover lost names or relaunch missing windows in 1 click.

## Features

- **2-way real macOS `Window → Name Window…` sync** — reads existing native Chrome window names automatically and syncs inline renames straight back to Chrome's native window title across multiple profiles.
- **Crash & restart recovery** — detects both **Not Reopened** windows and **Name Lost** windows (e.g., after crashes, restarts, or `Cmd + Shift + T`) using tab-set fingerprinting, with configurable **Recovery Banner** (default) or **Silent Auto Re-apply** mode.
- **Exact window & Tab Group relaunch** — restores tabs in order, pinned tabs, active tab, Tab Groups (names, colors, collapsed state), window bounds, and native macOS window names in 1 click (individually or in bulk).
- **Rolling snapshots & JSON backup** — automatic snapshots every 15 minutes + automatic pre-restart snapshots + manual labeled snapshots + full JSON export/import.
- **Popup & Full Dashboard** — fast toolbar popup (`Option + Shift + W`) plus a live-updating full-tab dashboard view, light & dark themes, and instant `/` search across window names, tab groups, and tabs.

## Install on macOS

1. **Clone or download this repository:**
   ```bash
   git clone https://github.com/jdegregorio/windowkeeper.git
   cd windowkeeper
   ```

2. **Install the macOS Native Naming Helper** (no `sudo` required):
   ```bash
   ./native-host/install.sh
   ```
   This registers `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.windowkeeper.host.json` for WindowKeeper's deterministic extension ID (`mplhohaeppgodnbgehkfnfioddbcingd`).

3. **Load the Extension in Chrome** (repeat in any Chrome profile you want tracked):
   - Open `chrome://extensions`
   - Toggle **Developer mode** (top right)
   - Click **Load unpacked** and select the [`extension/`](extension) folder
   - Pin **WindowKeeper** to your toolbar (shortcut: `Option + Shift + W`)

> **Note:** On first native sync, macOS may prompt once to allow Google Chrome to control Google Chrome via AppleEvents — click **Allow**. Without the macOS helper (or on non-macOS systems), the extension still works standalone with extension-managed window names.

## Architecture

- `extension/manifest.json` — MV3 manifest with a deterministic RSA public `key` so the extension ID stays identical across machines and Chrome profiles.
- `extension/shared/matcher.js` — Pure, unit-tested window fingerprinting, multi-profile AppleScript matching, and crash-safe reconciliation engine.
- `extension/background/service-worker.js` — Continuous debounced tracking, `chrome.storage.session`-based restart detection, rolling snapshots, toolbar badge alerts, and atomic single/bulk relaunch.
- `extension/popup/` — Toolbar popup & full-tab dashboard (`popup.html?mode=full`) with inline native renaming, expandable tab/group trees, recovery banner, bulk selection, snapshots, settings, and JSON export/import.
- `native-host/windowkeeper_host.py` — Lightweight macOS Native Messaging bridge using `/usr/bin/osascript -l JavaScript` to read and set Google Chrome's native `given name` window property (`Window → Name Window…`) with zero Accessibility permissions required.

## Running Tests

```bash
node --test tests/matcher.test.mjs tests/service-worker.test.mjs tests/ui.e2e.mjs
```

## Uninstall Native Helper

```bash
./native-host/uninstall.sh
```
