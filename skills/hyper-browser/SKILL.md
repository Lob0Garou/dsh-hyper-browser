---
name: hyper-browser
description: Primary 3-tier browser automation for DSH (hb_* tools): stealth headless background Chrome (9229), user's live logged-in Chrome via extension bridge (37086), fresh visible Chrome window (9230), and ephemeral isolated incognito contexts. Includes 4-tier trusted click, 5-stage file upload, Shadow DOM + OOPIF iframe piercing, and single-turn multi-step batching.
---

# Hyper Browser (`hb_*`)

Prefer plain HTTP when a simple fetch suffices. For interactive browser work, start directly with `hb_navigate` using the appropriate carrier from the 3-tier decision table below, reuse your logical session, batch related actions with `hb_batch`, and close the session with `hb_session({ action: "close" })` when done.

## 3-Tier Carrier Decision Table

| Tier | Carrier (`carrier`) | Transport & Port | Profile | Visible? | When to Use |
|---|---|---|---|---|---|
| **1 (Default)** | `"background"` *(alias `"dedicated"`)* | Direct CDP, port `9229` | `~/.dsh/chrome-cdp` | Headless (stealth Chrome UA, `--disable-extensions`, zero UI) | **Default for everything that can run in the background:** scraping, forms, uploads, research, unattended runs. |
| **1B** | `"isolated"` | Ephemeral incognito `BrowserContext` inside `background` (`9229`) | In-memory (wiped on close) | Headless | Multi-account A/B testing (`session: "acct-a"`, `session: "acct-b"`), clean cookie/storage isolation in <15ms. |
| **2** | `"logged_in"` *(alias `"personal"`)* | Chrome extension WebSocket bridge, port `37086` | User's open Chrome profile | User's live Chrome window | **When existing logins, cookies, sessions, or already-open tabs are needed** and background Chrome cannot access them. Auto-detaches debugger when idle/closed. |
| **3** | `"new_browser"` *(aliases `"window"`, `"headed"`)* | Independent Direct CDP, port `9230` | `~/.dsh/chrome-window` | Fresh visible Chrome window (`1366x900`) | **When a visible browser is required** (anti-bot, CAPTCHA, visual verification, headed OAuth) **without touching the user's personal Chrome profile**. |

## Core Loop (Fastest Pattern)

1. **`hb_navigate({ url, carrier? })`** — opens URL and immediately returns a compact semantic snapshot with `@eN` refs, `snapshotId`, and any hidden `<input type="file">` elements.
2. **Batch known steps with `hb_batch`** whenever 2+ actions are known (fill fields + upload + click + verify) — executes up to 40 steps in **ONE LLM turn**.
3. **Single actions**:
   - **`hb_click({ ref: "@e5" })`** — 4-tier escalating real trusted click (scroll + 5-point hit-test + OOPIF iframe coordinate translation + Shadow DOM piercing + automatic `userGesture` escalation + post-click diff). Also accepts `selector`, `text`, `xpath`, `x`/`y`, `touch: true`, `holdMs`.
   - **`hb_fill({ fields: [...] })` or `hb_fill({ ref: "@e2", value: "..." })`** — handles React/Vue inputs, `contenteditable`, `<select>`, ARIA comboboxes, and checkboxes/radios/switches (pass `"true"`/`"false"` for checkboxes; literal `"true"`/`"false"` stays text in text inputs). Always returns `verified: true/false`.
   - **`hb_upload({ ref: "@e9", paths: ["C:\\abs\\file.png"] })`** — 5-stage auto upload:
     1. Direct/associated `<input type="file">` (including hidden, Shadow DOM, and cross-origin iframes) via `DOM.setFileInputFiles`.
     2. CDP `Page.setInterceptFileChooserDialog` + trusted click on the trigger button (dynamic JS-created detached inputs & multi-input containers).
     3. `DataTransfer` `drop` / `paste` fallback for pure dropzones (`mode: "drop"` / `"paste"`).
     4. Document-wide unique `<input type="file">` auto-discovery.
     5. Windows `#32770` native Open File dialog UIA fallback (`mode: "native"` or `nativeDialogFallback: true`) for `showOpenFilePicker()`.
4. **Verify state cheaply**: prefer `hb_interact({ action: "verify", predicates: [...] })` (works across root and cross-origin OOPIF iframes) or `hb_snapshot({ diff: true })`. Use `hb_screenshot` only when visual inspection is needed.
5. **Dialogs**: if a response reports `OPEN DIALOG`, answer it immediately via `hb_interact({ action: "dialog", accept: true|false })`.
6. **Clean up**: call `hb_session({ action: "close" })` at task end to release tabs (or detach the extension debugger immediately on `logged_in`).
