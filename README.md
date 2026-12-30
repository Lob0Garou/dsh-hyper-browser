# dsh-hyper-browser

[![tests](https://github.com/Lob0Garou/dsh-hyper-browser/actions/workflows/tests.yml/badge.svg)](https://github.com/Lob0Garou/dsh-hyper-browser/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A zero-dependency 3-tier browser plugin for DeepSeek Harness (DSH): stealth headless
Chrome, the user's logged-in Chrome through an extension bridge, a fresh visible Chrome
window, and ephemeral isolated incognito contexts — all behind nine `hb_*` tools and one
bundled skill.

It targets Node.js >= 22 and DSH 0.2.2-rc.5+; it uses Node built-ins (`WebSocket`,
`fetch`) and has no npm runtime dependencies.

## Carriers

| Tier | `carrier` | Transport | Profile / state | When to use |
|---|---|---|---|---|
| 1 (default) | `background` (alias `dedicated`) | CDP `127.0.0.1:9229` | `~/.dsh/chrome-cdp` | Anything that can run headless: scraping, forms, uploads, unattended work |
| 1B | `isolated` | incognito `BrowserContext` inside `background` | ephemeral, wiped on close | Multi-account A/B checks with separate cookies and storage |
| 2 | `logged_in` (alias `personal`) | extension WebSocket bridge `127.0.0.1:37086` | the user's live Chrome | Existing logins, cookies, sessions, or open tabs |
| 3 | `new_browser` (aliases `window`, `headed`) | independent CDP `127.0.0.1:9230` | `~/.dsh/chrome-window` | A visible browser is required without touching the personal profile |

`background` and `new_browser` launch Chrome/Chromium/Edge/Brave with
`--disable-extensions`; the extension bridge only attaches to the logged-in profile for
Tier 2. Raw CDP on port 9222 is hard-disabled by default (`allowLegacyPersonalCdp:
false`). Tier 1 idle-clears owned tabs after 15 minutes; adopted Tier 2 tabs are never
closed automatically.

The full lifecycle rules and cleanup behavior are in
[docs/browser-lifecycle.md](docs/browser-lifecycle.md).

## Tools

| Tool | What it does |
|---|---|
| `hb_session` | status, list/switch/close tabs, close a session, and release carriers |
| `hb_navigate` | open a URL and return a compact snapshot with `@eN` refs and a `snapshotId` |
| `hb_snapshot` | 1-RTT DOMSnapshot with Shadow DOM and cross-origin OOPIF piercing; supports diffs |
| `hb_click` | four-tier trusted-click escalation: selector/ref/text, 5-point hit-test, iframe translation, `userGesture` |
| `hb_fill` | React/Vue inputs, `contenteditable`, selects, ARIA comboboxes, checkboxes/radios |
| `hb_upload` | five-stage upload: direct input, FileChooser interception, DataTransfer drop/paste, auto-discovery, Windows native dialog fallback |
| `hb_interact` | verify predicates, dialogs, and related low-level interactions |
| `hb_batch` | run up to 40 known steps in one model turn |
| `hb_screenshot` | inline JPEG/PNG screenshot attachment after the pending action |

The plugin also registers a `hyper-browser` skill (bundled at
[skills/hyper-browser/SKILL.md](skills/hyper-browser/SKILL.md)) that tells the agent which
carrier to use and in what order.

## Install

Requirements: DSH (`dsh --version` tested with `0.2.2-rc.5`), Node.js >= 22, and one
installed Chrome-family browser. Browser discovery checks standard Windows, macOS, and
Linux locations; set `HB_CHROME_PATH` to force an executable.

Install into a DSH profile from GitHub:

```powershell
dsh plugin --profile web add github:Lob0Garou/dsh-hyper-browser
```

The package ships `cordis.patch.yml` and exposes it through `dsh.bundle.patch`, so the
plugin row and its bundled skill are inserted into the profile. Start a new DSH session
after installing. The `dsh plugin` command forwards to the profile's `pnpm`, so a local
`file:` checkout or registry version follows the same form.

After the bridge binds, the optional DSH web route `GET /chrome/status` reports the
extension connection and version. It is mounted only when the host exposes a web server.

### Tier 2 extension

The `logged_in` carrier needs the DeepSeek Harness Chrome extension installed in the
user's normal Chrome profile and connected to `ws://127.0.0.1:37086/chrome/ws`. The
extension is a separate package and is not bundled here. The bridge validates the
extension origin against an allowlist, rejects wrong paths and origins, and auto-detaches
its debugger after the idle window (default 45 seconds) or on `hb_session` close.

## Configuration

`cordis.patch.yml` supplies these defaults:

```yaml
- insert:
    - id: dsh-hyper-browser
      name: dsh-hyper-browser
      config:
        defaultCarrier: background
        dedicatedPort: 9229
        windowPort: 9230
        extensionPort: 37086
        headless: true
        allowLegacyPersonalCdp: false
```

Additional config keys supported by the plugin entry: `dedicatedProfile`/`backgroundProfile`,
`windowProfile`, `downloadDir`, `enableExtensionBridge`, `extensionHost`,
`extensionAllowedOrigins`, `extensionPingIntervalMs`, `extensionRequestTimeoutMs`,
`personalIdleDetachMs`, and `allowLegacyPersonalCdp`.

Ports are local to `127.0.0.1`. If another process owns a port, the affected carrier or
status endpoint reports the startup error instead of silently reusing it.

## CLI

The package exposes `bin/hb.mjs` as `dsh-hb`:

```powershell
node bin/hb.mjs status
node bin/hb.mjs open https://example.com --carrier background
node bin/hb.mjs snapshot
```

`--carrier` accepts `background`, `logged_in`, `new_browser`, or `isolated`; `--headed`,
`--port`, `--window-port`, and `--extension-port` override the defaults. `batch` takes a
JSON step array as its second argument.

## Development

```powershell
npm test
npm run check
```

`npm test` runs two suites: the extension bridge/adaptor tests (4 scenarios) and the live
Chrome end-to-end checks (23 numbered checks). They launch real Chrome, start local
fixture servers, and use ephemeral ports where possible. CI runs the bridge suite on
Ubuntu and the full real-Chrome suite on Windows, with Node.js 22 and 24.

Useful files:

```text
lib/index.js               Cordis entry, config, bridge mount, skill registration
lib/browser-manager.mjs    carrier selection, Chrome launch, profiles, cleanup
lib/cdp-client.mjs         built-in CDP WebSocket client
lib/snapshot.mjs           1-RTT DOMSnapshot and compact refs
lib/actions.mjs            4-tier click, fill, 5-stage upload, batching
lib/tools.mjs              nine hb_* tool definitions
lib/extension-bridge.mjs   local RFC6455 server and wire protocol
lib/extension-adapter.mjs  extension transport mapping and idle detach
lib/native-dialog.mjs      Windows native file-dialog fallback
test/                      bridge, end-to-end, and fixture servers
docs/                      browser lifecycle details
```

## Limits

- Browser ports are local HTTP/WebSocket endpoints; treat them as privileged local
  surface. The extension bridge enforces an origin allowlist, but this is not a
  multi-user service.
- `logged_in` operates the user's live browser. Its adopted tabs are not auto-closed.
- `new_browser` and `background` are separate Chrome profiles; they do not inherit the
  personal profile's logins.
- The tests are real-browser integration tests, so a platform without a supported Chrome
  executable cannot run the full suite.

## License

MIT © 2026 Yuri Queiroz. See [LICENSE](LICENSE).
