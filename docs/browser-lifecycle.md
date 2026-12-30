# Hyper Browser 3-Tier Lifecycle

`dsh-hyper-browser` operates a 3-tier browser architecture with clean session isolation, predictable cleanup, and zero background interference:

| Tier | Carrier | Port / Transport | Profile | Lifecycle & Cleanup |
|---|---|---|---|---|
| **1 (Default)** | `background` *(alias `dedicated`)* | CDP `127.0.0.1:9229` | `~/.dsh/chrome-cdp` | Headless stealth Chrome (`--headless=new --no-startup-window`, `--disable-extensions`, non-headless Chrome UA, `navigator.webdriver` masked). Lazy-launched only on page creation/navigation or explicit `launch`. Owned tabs are closed on `hb_session({ action: "close" })` or after 15 idle minutes. |
| **1B** | `isolated` | Incognito `BrowserContext` inside `background` (`9229`) | Ephemeral in-memory | Created on demand per logical session; disposed cleanly via `Target.disposeBrowserContext` on session close or idle timeout. |
| **2** | `logged_in` *(alias `personal`)* | Extension WebSocket Bridge `ws://127.0.0.1:37086/chrome/ws` | User's live Chrome | Connects through the DeepSeek Harness Chrome extension (status exposed at `/chrome/status`). Debugger attaches only while active and auto-detaches when idle (`personalIdleDetachMs`, default 45s) or on `hb_session({ action: "close" })`. Adopted user tabs are never closed automatically. |
| **3** | `new_browser` *(aliases `window`, `headed`)* | Independent CDP `127.0.0.1:9230` | `~/.dsh/chrome-window` | Visible Chrome window (`1366x900`, `--disable-extensions`, no automation banner). Completely separate process/profile from `background` (`9229`). Owned tabs close on `hb_session({ action: "close" })` or idle timeout. |

## Session & Timer Rules

- **No accidental launches:** `hb_session({ action: "status" })`, `list_tabs`, and `close` / `close_tab` do not launch Chrome when it is not running.
- **Per-session serialization:** Mutating calls on the same logical session (scoped per DSH agent/conversation ID) execute serially to prevent tab clobbering.
- **Non-disruptive status checks:** `hb_session({ action: "status" })` is strictly read-only and never resets any session's idle cleanup timer.
- **Clean carrier switching:** Passing a different `carrier` on an existing logical session cleanly closes/detaches the previous carrier's session before binding the new one.
- **Owned-only cleanup:** Automatic close and idle cleanup only close tabs created by that session; adopted user tabs remain open unless explicitly closed via `close_tab`.
- **Plugin disposal:** All idle timers, extension sessions, the extension bridge server, and CDP WebSockets are closed cleanly when the plugin unloads.

## Running Tests

Run `npm.cmd test` with ports `9244` (`background` test Chrome) and `9245` (`new_browser` test Chrome) free. The suite binds the extension bridge on an ephemeral port (`0`) and uses disposable temporary Chrome profiles so live ports (`9229`, `9230`, `37086`) are never touched.
