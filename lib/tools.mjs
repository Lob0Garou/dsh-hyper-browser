/**
 * 9 crisp, OpenAPI-3.0/Gemini-compatible DSH tools for dsh-hyper-browser:
 *   1. hb_session     - status, connect/launch, list/new/switch/close tabs, sync_cookies, close
 *   2. hb_navigate    - goto / back / forward / reload + automatic snapshot
 *   3. hb_snapshot    - 1-RTT semantic DOMSnapshot (interactive/full/text, diff, viewport, subtreeRef, query)
 *   4. hb_click       - 4-tier escalating trusted CDP click (Shadow DOM + OOPIF iframes + auto-delta)
 *   5. hb_fill        - single field or batch fields[] (input/textarea/contenteditable/select/checkbox) with readback verification
 *   6. hb_upload      - 5-stage bulletproof file attachment (CDP direct -> FileChooser intercept -> DataTransfer drop/paste -> doc-wide -> Windows UIA)
 *   7. hb_interact    - press, type_keys, hover, scroll, drag, dialog, wait, verify, eval, network, console, downloads
 *   8. hb_batch       - multi-step runner (up to 40 steps in ONE LLM turn) with stop-on-error + trace + final snapshot
 *   9. hb_screenshot  - viewport / fullPage / element capture returned inline as DSH image attachment
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureSnapshot } from './snapshot.mjs';
import {
  smartClick,
  smartFill,
  smartUpload,
  smartNavigate,
  smartEval,
  sendKeyChord,
  verifyPredicates,
  runBatch,
  resolveTarget,
  waitForSettled,
  computeFrameViewportOffset,
} from './actions.mjs';
import { normalizeCarrier } from './browser-manager.mjs';
import { HbError } from './cdp-client.mjs';

const SESSION_PROP = {
  type: 'string',
  description: 'Logical session name (default "default"). Reuse the same name across steps of one task.',
};

const CARRIER_PROP = {
  type: 'string',
  enum: ['background', 'logged_in', 'new_browser', 'isolated', 'dedicated', 'personal', 'window'],
  description:
    '3-tier browser carrier: '
    + '"background" (default; headless stealth Chrome on 9229, zero UI/popups — use whenever background execution works), '
    + '"logged_in" (alias "personal"; user\'s already-open logged-in Chrome via extension bridge on 37086, zero approval modal, auto-detaches when idle/closed — use when existing logins/cookies/open tabs are needed), '
    + '"new_browser" (alias "window"; fresh visible Chrome window on 9230, zero modal, zero automation banner — use when a visible browser is needed for anti-bot/CAPTCHA/visual checks without the user\'s personal profile), '
    + 'or "isolated" (ephemeral incognito context inside background Chrome for multi-account A/B testing). '
    + '(Legacy alias "dedicated" maps to "background".)',
};

/**
 * Guarantee every tool output passes DSH's strict `snapshotJsonValue` lossless JSON contract:
 * - No `undefined` own properties (omitted on objects, mapped to `null` in arrays)
 * - No `NaN`, `Infinity`, `-Infinity`, or `-0`
 * - Only plain `{}` objects and dense `[]` arrays, with cycle protection
 */
export function sanitizeLosslessJson(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return null;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        arr[i] = item === undefined || typeof item === 'function' || typeof item === 'symbol'
          ? null
          : sanitizeLosslessJson(item, seen);
      }
      return arr;
    }
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
    if (value instanceof Error) return { name: String(value.name || 'Error'), message: String(value.message || '') };
    if (value instanceof Map) {
      const obj = {};
      for (const [k, v] of value.entries()) {
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        obj[String(k)] = sanitizeLosslessJson(v, seen);
      }
      return obj;
    }
    if (value instanceof Set) {
      return [...value].map((v) => (v === undefined ? null : sanitizeLosslessJson(v, seen)));
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[key] = sanitizeLosslessJson(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function makeOutput(renderFn) {
  return {
    schema: { type: 'object', additionalProperties: true },
    render(args, value) {
      if (renderFn) return renderFn(args, value);
      if (value && typeof value === 'object' && typeof value.text === 'string') {
        const blocks = [{ type: 'text', text: value.text }];
        if (value.image) blocks.push({ type: 'image', attachment: value.image });
        return blocks;
      }
      return [{ type: 'text', text: JSON.stringify(value ?? null) }];
    },
  };
}

function formatErr(toolName, err) {
  const code = err instanceof HbError ? err.code : (err?.code || 'ERROR');
  const msg = err?.message || String(err);
  let hint = '';
  if (code === 'STALE_REF') {
    hint = '\n[next] Call hb_snapshot to refresh @e refs.';
  } else if (code === 'EXTENSION_NOT_CONNECTED' || code === 'EXTENSION_UNAVAILABLE') {
    hint = '\n[next] Ensure the DeepSeek Harness Chrome extension is connected, or use carrier="background" (headless) / carrier="new_browser" (visible window).';
  } else if (code === 'LEGACY_9222_DISABLED') {
    hint = '\n[next] Use carrier="logged_in" directly (uses the Chrome extension bridge with zero approval prompts).';
  } else if (code === 'USE_UPLOAD') {
    hint = '\n[next] Use hb_upload with paths:[...] instead of hb_fill.';
  }
  return {
    ok: false,
    code,
    error: msg,
    text: `[${toolName}:${code}] ${msg}${hint}`,
  };
}

function ownerPrefixOf(exec) {
  const ownerId = exec?.agent?.id || exec?.agent?.session?.id || '';
  return ownerId ? `${ownerId}::` : '';
}

function sessionKeyOf(args, exec) {
  const logical = String(args?.session || 'default').trim() || 'default';
  const prefix = ownerPrefixOf(exec);
  return { logical, prefix, key: `${prefix}${logical}` };
}

export function createHyperBrowserTools({
  manager,
  attachments = null,
  extensionAdapter = null,
  disposers = null,
}) {
  /** @type {Map<string, string>} sessionKey -> normalized carrier ('background'|'logged_in'|'new_browser'|'isolated') */
  const sessionCarriers = new Map();

  const currentBoundCarrier = (key) => {
    if (sessionCarriers.has(key)) return sessionCarriers.get(key);
    if (manager.contexts.has(key)) return normalizeCarrier(manager.contexts.get(key).requestedCarrier, manager.defaultCarrier);
    return null;
  };

  const resolveCarrier = (key, explicitCarrier, fallback = manager.defaultCarrier) => {
    if (explicitCarrier) return normalizeCarrier(explicitCarrier, fallback);
    const bound = currentBoundCarrier(key);
    if (bound) return bound;
    return normalizeCarrier(fallback, 'background');
  };

  const switchCarrierIfNeeded = async (key, nextCarrier) => {
    const prev = currentBoundCarrier(key);
    if (!prev || prev === nextCarrier) return;
    if (prev === 'logged_in') {
      if (extensionAdapter) {
        await extensionAdapter.closeSession(key, { force: false }).catch(() => {});
      }
    } else if (manager.contexts.has(key)) {
      await manager.closeSession(key).catch(() => {});
    }
    sessionCarriers.delete(key);
  };

  const requireExtensionAdapter = () => {
    if (!extensionAdapter) {
      throw new HbError(
        'EXTENSION_UNAVAILABLE',
        `carrier="logged_in" requires the Chrome extension bridge (port ${manager.extensionPort}), which is not initialized. Use carrier="background" or carrier="new_browser".`,
      );
    }
    return extensionAdapter;
  };

  const ensureCdpPage = async (args, exec, effectiveCarrier) => {
    const { key } = sessionKeyOf(args, exec);
    await switchCarrierIfNeeded(key, effectiveCarrier);
    const hasNavStep = Array.isArray(args?.steps) && args.steps.some((s) => s?.action === 'navigate');
    const page = await manager.ensurePage(key, {
      carrier: effectiveCarrier,
      ...(args?.headless !== undefined ? { headless: Boolean(args.headless) } : {}),
      navigation: Boolean(args?.url || hasNavStep),
    });
    sessionCarriers.set(key, page.requestedCarrier);
    return page;
  };

  const defs = [
    // 1. hb_session
    {
      name: 'hb_session',
      description:
        'Use hb_navigate directly for normal work. Reuse the default session and close it when done. '
        + 'Manage 3-tier Hyper Browser carriers ("background" headless 9229, "logged_in" user Chrome via extension bridge 37086, '
        + '"new_browser" fresh visible Chrome window on 9230, "isolated" incognito context), tabs, and session cleanup.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'connect', 'launch', 'list_tabs', 'new_tab', 'switch_tab', 'close_tab', 'sync_cookies', 'close'],
            description: 'Session or tab lifecycle operation.',
          },
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          headless: { type: 'boolean', description: 'For launch on background carrier: run headless (default true). Use carrier="new_browser" for a visible Chrome window.' },
          url: { type: 'string', description: 'Optional initial URL for new_tab or tab adoption filter.' },
          targetId: { type: 'string', description: 'Target tab ID for switch_tab or close_tab.' },
          domains: {
            type: 'array',
            items: { type: 'string' },
            description: 'Legacy sync_cookies domain filter (disabled by default; prefer carrier="logged_in" directly).',
          },
        },
      },
      output: makeOutput(),
      timeoutMs: 45_000,
      isConcurrencySafe: (args) => args?.action === 'status' || args?.action === 'list_tabs',
      async execute(args, exec) {
        try {
          const a = args || {};
          const { logical, prefix, key } = sessionKeyOf(a, exec);
          switch (a.action) {
            case 'status': {
              const st = await manager.status(prefix);
              return { ok: true, ...st, text: JSON.stringify(st, null, 2) };
            }
            case 'connect':
            case 'launch': {
              const carrier = resolveCarrier(
                key,
                a.carrier,
                a.action === 'launch' ? 'background' : manager.defaultCarrier,
              );
              await switchCarrierIfNeeded(key, carrier);
              if (carrier === 'logged_in') {
                const adapter = requireExtensionAdapter();
                const res = await adapter.handleSession(key, logical, a);
                if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
                return res;
              }
              if (!a.url && (carrier === 'background' || carrier === 'new_browser') && !manager.contexts.has(key)) {
                await manager.ensureCarrier(carrier, {
                  headless: carrier === 'new_browser' ? false : a.headless,
                });
                sessionCarriers.set(key, carrier);
                const msg = carrier === 'new_browser'
                  ? 'Visible new_browser Chrome ready. Navigate to open a page.'
                  : 'Background headless Chrome ready. Navigate to open a page.';
                return { ok: true, session: logical, carrier, text: msg };
              }
              const page = await manager.ensurePage(key, {
                navigation: true,
                url: a.url,
                carrier,
                headless: carrier === 'new_browser' ? false : a.headless,
                adoptUrl: a.url,
              });
              sessionCarriers.set(key, page.requestedCarrier);
              const out = { ok: true, session: logical, carrier: page.requestedCarrier, targetId: page.targetId };
              return { ...out, text: `Connected session "${logical}" via ${page.requestedCarrier} (targetId=${page.targetId}).` };
            }
            case 'list_tabs': {
              const carrier = resolveCarrier(key, a.carrier);
              if (carrier === 'logged_in') {
                const adapter = requireExtensionAdapter();
                return await adapter.handleSession(key, logical, a);
              }
              const rows = await manager.listTabs(key, carrier);
              return {
                ok: true,
                tabs: rows,
                text: rows.map((r) => `${r.current ? '* ' : '  '}[${r.targetId}] ${r.title || '(untitled)'} — ${r.url}`).join('\n') || '(no tabs)',
              };
            }
            case 'new_tab': {
              const carrier = resolveCarrier(key, a.carrier);
              await switchCarrierIfNeeded(key, carrier);
              if (carrier === 'logged_in') {
                const adapter = requireExtensionAdapter();
                const res = await adapter.handleSession(key, logical, a);
                if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
                return res;
              }
              const res = await manager.newTab(key, a.url || 'about:blank', { carrier });
              sessionCarriers.set(key, res.requestedCarrier);
              return { ok: true, targetId: res.targetId, text: `Opened tab ${res.targetId} (${a.url || 'about:blank'}).` };
            }
            case 'switch_tab': {
              if (!a.targetId) throw new HbError('INVALID_ARGS', 'switch_tab requires targetId.');
              const carrier = resolveCarrier(key, a.carrier);
              await switchCarrierIfNeeded(key, carrier);
              if (carrier === 'logged_in') {
                const adapter = requireExtensionAdapter();
                const res = await adapter.handleSession(key, logical, a);
                if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
                return res;
              }
              const res = await manager.switchTab(key, a.targetId, { carrier });
              sessionCarriers.set(key, res.requestedCarrier);
              return { ok: true, targetId: res.targetId, text: `Switched session "${logical}" to tab ${res.targetId}.` };
            }
            case 'close_tab': {
              const carrier = resolveCarrier(key, a.carrier);
              if (carrier === 'logged_in') {
                const adapter = requireExtensionAdapter();
                return await adapter.handleSession(key, logical, a);
              }
              const res = await manager.closeTab(key, a.targetId, { carrier });
              return { ok: true, ...res, text: res.closed ? `Closed tab ${res.closed}.` : 'No current tab.' };
            }
            case 'sync_cookies': {
              const res = await manager.syncCookies({
                fromCarrier: 'logged_in',
                toSession: key,
                domains: a.domains || [],
              });
              if (res && res.ok === false) return res;
              return { ok: true, ...res, text: `Synced ${res.copied} cookie(s) across ${res.domains?.length || 0} domain(s) into session "${logical}".` };
            }
            case 'close': {
              const bound = currentBoundCarrier(key);
              const explicit = a.carrier ? normalizeCarrier(a.carrier) : null;
              let closed = false;
              if ((bound === 'logged_in' || explicit === 'logged_in') && extensionAdapter) {
                const extRes = await extensionAdapter.closeSession(key, { force: false });
                if (extRes?.closed !== false) closed = true;
              }
              if (manager.contexts.has(key)) {
                const cdpRes = await manager.closeSession(key);
                if (cdpRes?.closed) closed = true;
              }
              sessionCarriers.delete(key);
              return {
                ok: true,
                closed,
                session: logical,
                text: closed ? `Closed session "${logical}".` : `Session "${logical}" was not open.`,
              };
            }
            default:
              throw new HbError('INVALID_ARGS', `Unknown action "${a.action}"`);
          }
        } catch (err) {
          return formatErr('hb_session', err);
        }
      },
    },

    // 2. hb_navigate
    {
      name: 'hb_navigate',
      description: 'Navigate to a URL (or back/forward/reload) and immediately return a compact semantic snapshot with @e refs and hidden file inputs — saving a separate snapshot turn.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          url: { type: 'string', description: 'Complete http(s) URL to open.' },
          action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Navigation mode (default "goto").' },
          autoSnapshot: { type: 'boolean', description: 'Include initial interactive snapshot in response (default true).' },
          timeoutMs: { type: 'number', description: 'Navigation timeout in ms (default 20000).' },
        },
      },
      output: makeOutput(),
      timeoutMs: 35_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleNavigate(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const res = await smartNavigate(page.browser, page.sessionId, a);
          const text = res.outline
            ? `Navigated (${res.waited}) → ${res.url}\n\n${res.outline}`
            : `Navigated (${res.waited}) → ${res.url} (${res.title})`;
          return { ...res, text };
        } catch (err) {
          return formatErr('hb_navigate', err);
        }
      },
    },

    // 3. hb_snapshot
    {
      name: 'hb_snapshot',
      description: 'Capture a 1-RTT semantic page outline with stable @eN refs across top frame, Open Shadow DOM, same-origin iframes, and cross-origin OOPIF iframes. Always surfaces hidden <input type="file"> elements.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          mode: { type: 'string', enum: ['interactive', 'full', 'text'], description: 'Outline mode (default "interactive").' },
          diff: { type: 'boolean', description: 'Return only changes ([+] added, [~] changed, # removed) since previous snapshot on this tab.' },
          scope: { type: 'string', enum: ['full', 'viewport'], description: 'Capture full document (default) or visible viewport only.' },
          subtreeRef: { type: 'string', description: 'Slice outline to one container ref (e.g. "@e14").' },
          query: { type: 'string', description: 'Filter outline lines matching this case-insensitive substring (keeps all @e refs valid).' },
          maxChars: { type: 'number', description: 'Character cap (default 16000).' },
          continuation: { type: 'string', description: 'Continuation cursor returned when truncated:true.' },
        },
      },
      output: makeOutput(),
      timeoutMs: 25_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleSnapshot(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const res = await captureSnapshot(page.browser, page.sessionId, a);
          if (!res.ok) return { ...res, text: `[hb_snapshot:${res.code}] ${res.error}` };
          const tail = res.truncated ? `\n# truncated — pass continuation="${res.continuation}" for more` : '';
          return { ...res, text: `${res.outline}${tail}` };
        } catch (err) {
          return formatErr('hb_snapshot', err);
        }
      },
    },

    // 4. hb_click
    {
      name: 'hb_click',
      description: 'Click an element using 4-tier escalating real trusted CDP mouse input (scroll + 5-point hit-test + OOPIF iframe coordinate translation + Shadow DOM piercing + MutationObserver settle + automatic userGesture DOM escalation). Returns post-click evidence and compact page delta.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          ref: { type: 'string', description: 'Preferred: @eN ref from latest hb_snapshot (works across Shadow DOM & cross-origin iframes).' },
          selector: { type: 'string', description: 'CSS selector fallback (automatically pierces open Shadow DOM & same-origin iframes).' },
          text: { type: 'string', description: 'Visible text or aria-label fallback.' },
          xpath: { type: 'string', description: 'XPath expression fallback.' },
          index: { type: 'number', description: '0-based index when multiple matches exist for selector/text/xpath.' },
          x: { type: 'number', description: 'Viewport x CSS px (last resort for canvas/WebGL).' },
          y: { type: 'number', description: 'Viewport y CSS px (last resort for canvas/WebGL).' },
          button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button (default "left").' },
          clickCount: { type: 'number', description: '1 for single click (default), 2 for double click.' },
          modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] }, description: 'Modifier keys held during click.' },
          holdMs: { type: 'number', description: 'Optional hold duration in ms for long-press controls.' },
          touch: { type: 'boolean', description: 'Use trusted touchStart/touchEnd for mobile H5 widgets.' },
          force: { type: 'boolean', description: 'Click even if disabled/obscured.' },
          snapshotId: { type: 'string', description: 'Optional snapshotId from hb_snapshot for strict stale-ref protection.' },
          includeDelta: { type: 'boolean', description: 'Include compact diff of page changes after click (default true).' },
        },
      },
      output: makeOutput(),
      timeoutMs: 25_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleClick(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const res = await smartClick(page.browser, page.sessionId, a);
          const parts = [
            `Clicked via ${res.via}${res.tag ? ` <${res.tag}>` : ''}${res.text ? ` ${JSON.stringify(res.text)}` : ''} | urlChanged=${res.urlChanged} domMutated=${res.domMutated}`,
          ];
          if (res.dialog) parts.push(`OPEN DIALOG (${res.dialog.type}): ${JSON.stringify(res.dialog.message)}`);
          if (res.delta?.outline) parts.push('', res.delta.outline);
          return { ...res, text: parts.join('\n') };
        } catch (err) {
          return formatErr('hb_click', err);
        }
      },
    },

    // 5. hb_fill
    {
      name: 'hb_fill',
      description: 'Fill a single input/textarea/contenteditable/select/checkbox OR a batch of form fields[] in one call. Handles React/Vue controlled inputs, rich editors (ProseMirror/Lexical/Quill), native <select>, and ARIA comboboxes. Always returns verified readback.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          ref: { type: 'string', description: '@eN ref of the field.' },
          selector: { type: 'string', description: 'CSS selector of the field (pierces Shadow DOM & same-origin iframes).' },
          text: { type: 'string', description: 'Label/placeholder text matcher for the field.' },
          value: { type: 'string', description: 'Value to enter (string; for checkboxes/radios/switches pass "true" or "false").' },
          clear: { type: 'boolean', description: 'Replace existing value (default true); false appends.' },
          submit: { type: 'boolean', description: 'Press Enter after filling (default false).' },
          snapshotId: { type: 'string', description: 'Optional snapshotId for stale-ref protection.' },
          fields: {
            type: 'array',
            description: 'Fill multiple form fields in a single call.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['value'],
              properties: {
                ref: { type: 'string' },
                selector: { type: 'string' },
                label: { type: 'string' },
                value: { type: 'string', description: 'Value to enter (string; pass "true" or "false" for checkboxes/radios/switches).' },
                clear: { type: 'boolean' },
              },
            },
          },
        },
      },
      output: makeOutput(),
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleFill(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          // Do NOT blindly coerce "true"/"false" to boolean — actions.mjs checks element type (checkbox/radio/switch vs text input)
          const res = await smartFill(page.browser, page.sessionId, a);
          const text = Array.isArray(res.fields)
            ? res.fields.map((f) => `${f.ok ? 'OK' : 'FAIL'} ${f.target} (${f.kind || 'err'}${f.verified !== undefined ? `, verified=${f.verified}` : ''}${f.error ? `: ${f.error}` : ''})`).join('\n')
            : `Filled (${res.kind}) verified=${res.verified}${res.value !== undefined ? ` val=${JSON.stringify(res.value)}` : ''}${res.checked !== undefined ? ` checked=${res.checked}` : ''}`;
          return { ...res, text };
        } catch (err) {
          return formatErr('hb_fill', err);
        }
      },
    },

    // 6. hb_upload
    {
      name: 'hb_upload',
      description: '5-stage bulletproof local file upload: (1) direct/associated <input type=file> piercing Shadow DOM + cross-origin iframes via CDP DOM.setFileInputFiles, (2) CDP Page.setInterceptFileChooserDialog + trusted click for dynamically created detached inputs & multi-input containers, (3) DataTransfer drop/paste for pure dropzones with no <input type=file>, (4) deep document-wide unique file input auto-discovery, (5) Windows native #32770 UIA fallback for showOpenFilePicker().',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['paths'],
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'One or more absolute local file paths on disk to attach.',
          },
          ref: { type: 'string', description: '@eN ref of the <input type=file>, visible Upload/Attach button, or dropzone.' },
          selector: { type: 'string', description: 'CSS selector of the input, upload trigger button, or dropzone.' },
          text: { type: 'string', description: 'Visible text of the Upload/Attach button or dropzone.' },
          xpath: { type: 'string', description: 'XPath of the input or upload trigger.' },
          mode: {
            type: 'string',
            enum: ['auto', 'direct', 'chooser', 'drop', 'paste', 'native'],
            description: 'Upload strategy (default "auto" tries stages 1->2->3->4 seamlessly). Use "drop" for pure dropzones, "paste" for rich editors, "native" for showOpenFilePicker().',
          },
          nativeDialogFallback: { type: 'boolean', description: 'Also attempt Windows native #32770 UIA dialog handling if CDP stages do not match (default false).' },
          snapshotId: { type: 'string', description: 'Optional snapshotId for stale-ref check.' },
        },
      },
      output: makeOutput(),
      timeoutMs: 35_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleUpload(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const res = await smartUpload(page.browser, page.sessionId, a);
          const lines = [
            `Uploaded ${res.filesAttached} file(s) via ${res.method} | domMutated=${res.domMutated}`,
          ];
          if (res.verifiedFiles?.length) {
            lines.push(`verified: ${res.verifiedFiles.map((f) => `${f.name} (${f.size}B)`).join(', ')}`);
          } else if (res.names?.length) {
            lines.push(`files: ${res.names.join(', ')}`);
          }
          if (res.delta?.outline) lines.push('', res.delta.outline);
          return { ...res, text: lines.join('\n') };
        } catch (err) {
          return formatErr('hb_upload', err);
        }
      },
    },

    // 7. hb_interact
    {
      name: 'hb_interact',
      description: 'Secondary page actions: press key/chord, hover, scroll, drag, answer JS dialog (alert/confirm/prompt), wait/verify predicates, evaluate JS, drain console/network logs, or inspect downloads.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['press', 'type_keys', 'hover', 'scroll', 'drag', 'dialog', 'wait', 'verify', 'eval', 'network', 'network_body', 'console', 'downloads'],
            description: 'Secondary interaction or inspection command.',
          },
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          ref: { type: 'string', description: 'Target @eN ref (for hover/scroll).' },
          selector: { type: 'string', description: 'CSS selector (for hover/scroll/wait).' },
          key: { type: 'string', description: 'For press: key or chord (e.g. "Enter", "Escape", "Control+A").' },
          repeat: { type: 'number', description: 'Repeat count for press (1-100).' },
          text: { type: 'string', description: 'For type_keys (raw text insertion), dialog promptText, or wait text.' },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction.' },
          deltaX: { type: 'number', description: 'Horizontal scroll delta px.' },
          deltaY: { type: 'number', description: 'Vertical scroll delta px.' },
          fromX: { type: 'number' },
          fromY: { type: 'number' },
          toX: { type: 'number' },
          toY: { type: 'number' },
          accept: { type: 'boolean', description: 'For dialog: true accepts, false dismisses.' },
          code: { type: 'string', description: 'For eval: JS expression or statements.' },
          filter: { type: 'string', description: 'For network: URL substring filter.' },
          requestId: { type: 'string', description: 'For network_body: requestId from network output.' },
          clear: { type: 'boolean', description: 'For network: clear buffer after reading.' },
          ms: { type: 'number', description: 'For wait: sleep duration in ms (alias for timeoutMs, max 15000).' },
          timeoutMs: { type: 'number', description: 'For wait/verify/eval: timeout in ms.' },
          stableSamples: { type: 'number', description: 'For verify: consecutive matching polls required (default 2).' },
          predicates: {
            type: 'array',
            description: 'For verify: AND list of predicates.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['kind'],
              properties: {
                kind: { type: 'string', enum: ['selector', 'text', 'value', 'url', 'count', 'files'] },
                selector: { type: 'string' },
                state: { type: 'string', enum: ['visible', 'attached', 'hidden', 'detached'] },
                equals: { type: 'string' },
                contains: { type: 'string' },
                pattern: { type: 'string' },
                min: { type: 'number' },
                max: { type: 'number' },
              },
            },
          },
        },
      },
      output: makeOutput(),
      timeoutMs: 35_000,
      isConcurrencySafe: (args) => ['network', 'network_body', 'console', 'downloads', 'verify'].includes(args?.action),
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleInteract(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const { browser, sessionId } = page;
          switch (a.action) {
            case 'press': {
              const r = await sendKeyChord(browser, sessionId, a.key, { repeat: a.repeat });
              await waitForSettled(browser, sessionId);
              return { ...r, text: `Pressed ${a.key} (x${r.repeat}).` };
            }
            case 'type_keys': {
              await browser.send('Input.insertText', { text: String(a.text ?? '') }, { sessionId });
              await waitForSettled(browser, sessionId);
              return { ok: true, text: `Inserted ${String(a.text ?? '').length} chars at caret.` };
            }
            case 'hover': {
              const resolved = await resolveTarget(browser, sessionId, a);
              try {
                const box = await browser.send('Runtime.callFunctionOn', {
                  objectId: resolved.objectId,
                  returnByValue: true,
                  functionDeclaration: `function () {
                    this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
                    const r = this.getBoundingClientRect();
                    let ox = 0, oy = 0;
                    let win = (this.ownerDocument || document).defaultView;
                    while (win && win !== window && win.frameElement) {
                      const fr = win.frameElement.getBoundingClientRect();
                      const cs = win.parent.getComputedStyle(win.frameElement);
                      ox += fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
                      oy += fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
                      win = win.parent;
                    }
                    return JSON.stringify({ x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy });
                  }`,
                }, { sessionId: resolved.sessionId });
                const pt = JSON.parse(box.result?.value || '{}');
                const oopifOffset = resolved.sessionId !== sessionId
                  ? await computeFrameViewportOffset(browser, sessionId, resolved.sessionId)
                  : { x: 0, y: 0 };
                const hx = Math.round((pt.x || 0) + oopifOffset.x);
                const hy = Math.round((pt.y || 0) + oopifOffset.y);
                await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hx, y: hy, button: 'none', buttons: 0 }, { sessionId });
                await waitForSettled(browser, sessionId);
                return { ok: true, x: hx, y: hy, text: `Hovered (${hx}, ${hy}).` };
              } finally {
                await resolved.release();
              }
            }
            case 'scroll': {
              if (a.ref || a.selector) {
                const resolved = await resolveTarget(browser, sessionId, a);
                try {
                  await browser.send('Runtime.callFunctionOn', {
                    objectId: resolved.objectId,
                    functionDeclaration: 'function () { this.scrollIntoView({ block: "center", inline: "center" }); }',
                  }, { sessionId: resolved.sessionId });
                } finally {
                  await resolved.release();
                }
                return { ok: true, text: 'Scrolled target into view.' };
              }
              const dx = Number(a.deltaX ?? (a.direction === 'left' ? -400 : a.direction === 'right' ? 400 : 0));
              const dy = Number(a.deltaY ?? (a.direction === 'up' ? -600 : a.direction === 'down' ? 600 : 500));
              const r = await browser.send('Runtime.evaluate', {
                expression: `(() => { const b = window.scrollY; window.scrollBy(${dx}, ${dy}); return JSON.stringify({ before: Math.round(b), after: Math.round(window.scrollY), max: Math.round(document.documentElement.scrollHeight - window.innerHeight) }); })()`,
                returnByValue: true,
              }, { sessionId });
              const info = JSON.parse(r.result?.value || '{}');
              return { ok: true, ...info, text: `Scrolled scrollY ${info.before} -> ${info.after} (max ${info.max}).` };
            }
            case 'drag': {
              const steps = 12;
              await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(a.fromX), y: Math.round(a.fromY), button: 'none', buttons: 0 }, { sessionId });
              await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(a.fromX), y: Math.round(a.fromY), button: 'left', buttons: 1, clickCount: 1 }, { sessionId });
              for (let i = 1; i <= steps; i++) {
                const t = i / steps;
                await browser.send('Input.dispatchMouseEvent', {
                  type: 'mouseMoved',
                  x: Math.round(a.fromX + (a.toX - a.fromX) * t),
                  y: Math.round(a.fromY + (a.toY - a.fromY) * t),
                  button: 'left',
                  buttons: 1,
                }, { sessionId });
              }
              await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(a.toX), y: Math.round(a.toY), button: 'left', buttons: 0, clickCount: 1 }, { sessionId });
              await waitForSettled(browser, sessionId);
              return { ok: true, text: `Dragged (${a.fromX},${a.fromY}) -> (${a.toX},${a.toY}).` };
            }
            case 'dialog': {
              const dlg = browser.getDialog(sessionId);
              await browser.send('Page.handleJavaScriptDialog', {
                accept: a.accept !== false,
                ...(a.text !== undefined ? { promptText: String(a.text) } : {}),
              }, { sessionId: dlg?.sessionId || sessionId });
              return { ok: true, accepted: a.accept !== false, text: `${a.accept !== false ? 'Accepted' : 'Dismissed'} JS dialog.` };
            }
            case 'wait': {
              if (a.selector || a.text) {
                const pred = a.selector
                  ? { kind: 'selector', selector: a.selector, state: 'visible' }
                  : { kind: 'text', contains: a.text };
                const r = await verifyPredicates(browser, sessionId, { predicates: [pred], timeoutMs: a.timeoutMs || a.ms || 10_000, stableSamples: 1 });
                return { ...r, text: `Wait ${r.verdict} (${r.elapsedMs}ms): ${JSON.stringify(r.results)}` };
              }
              const ms = Math.max(0, Math.min(Number(a.ms ?? a.timeoutMs) || 500, 15_000));
              await new Promise((r) => setTimeout(r, ms));
              return { ok: true, waitedMs: ms, text: `Waited ${ms}ms.` };
            }
            case 'verify': {
              const r = await verifyPredicates(browser, sessionId, {
                predicates: a.predicates || [],
                timeoutMs: a.timeoutMs || 5000,
                stableSamples: a.stableSamples ?? 2,
              });
              return { ...r, text: `Verify ${r.verdict} (${r.polls} polls, ${r.elapsedMs}ms): ${JSON.stringify(r.results ?? r.reason)}` };
            }
            case 'eval': {
              return await smartEval(browser, sessionId, a.code, {
                timeoutMs: Math.min(Number(a.timeoutMs) || 20_000, 30_000),
              });
            }
            case 'network': {
              const rows = browser.drainNetwork(sessionId, { filter: a.filter || '', clear: Boolean(a.clear) });
              return {
                ok: true,
                requests: rows,
                text: rows.map((r) => `${r.requestId} ${r.method} ${r.status || r.state} ${r.url}`).join('\n') || '(no network requests recorded)',
              };
            }
            case 'network_body': {
              if (!a.requestId) throw new HbError('INVALID_ARGS', 'network_body requires requestId.');
              const body = await browser.send('Network.getResponseBody', { requestId: a.requestId }, { sessionId });
              const raw = body.base64Encoded ? `[base64 ${body.body.length} chars]` : String(body.body || '');
              const capped = raw.length > 20_000 ? `${raw.slice(0, 20_000)}\n...(truncated ${raw.length} chars)` : raw;
              return { ok: true, base64Encoded: Boolean(body.base64Encoded), text: capped };
            }
            case 'console': {
              const logs = browser.drainConsole(sessionId);
              return {
                ok: true,
                logs,
                text: logs.map((l) => `[${l.type}] ${l.text}`).join('\n') || '(no new console entries)',
              };
            }
            case 'downloads': {
              const list = [...browser.downloads.values()];
              return { ok: true, downloads: list, text: JSON.stringify(list, null, 2) };
            }
            default:
              throw new HbError('INVALID_ARGS', `Unknown hb_interact action "${a.action}"`);
          }
        } catch (err) {
          return formatErr('hb_interact', err);
        }
      },
    },

    // 8. hb_batch
    {
      name: 'hb_batch',
      description: 'Execute a sequence of up to 40 browser steps (navigate, click, fill, upload, press, scroll, wait, verify, eval, snapshot) in ONE single LLM turn. Stops on first error with step-by-step trace + final page snapshot.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['steps'],
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          stopOnError: { type: 'boolean', description: 'Stop at first failing step (default true).' },
          finalSnapshot: { type: 'boolean', description: 'Append compact final page snapshot (default true).' },
          steps: {
            type: 'array',
            description: 'Ordered list of browser actions to execute back-to-back.',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['action'],
              properties: {
                action: { type: 'string', enum: ['navigate', 'click', 'fill', 'upload', 'press', 'scroll', 'wait', 'verify', 'eval', 'snapshot'] },
                url: { type: 'string' },
                ref: { type: 'string' },
                selector: { type: 'string' },
                text: { type: 'string' },
                xpath: { type: 'string' },
                value: { type: 'string' },
                paths: { type: 'array', items: { type: 'string' } },
                mode: { type: 'string' },
                key: { type: 'string' },
                code: { type: 'string' },
                ms: { type: 'number' },
                timeoutMs: { type: 'number' },
                deltaY: { type: 'number' },
                direction: { type: 'string' },
                submit: { type: 'boolean' },
                force: { type: 'boolean' },
                predicates: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['kind'],
                    properties: {
                      kind: { type: 'string', enum: ['selector', 'text', 'value', 'url', 'count', 'files'] },
                      selector: { type: 'string' },
                      state: { type: 'string' },
                      equals: { type: 'string' },
                      contains: { type: 'string' },
                      min: { type: 'number' },
                      max: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      output: makeOutput(),
      timeoutMs: 90_000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleBatch(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const res = await runBatch(page.browser, page.sessionId, a.steps, {
            stopOnError: a.stopOnError !== false,
            finalSnapshot: a.finalSnapshot !== false,
          });
          const header = `Batch ${res.ok ? 'OK' : `FAILED at step ${res.failedAt}`} (${res.completed}/${res.total} steps, ${res.totalMs}ms)`;
          const lines = res.trace.map((t) => `  [${t.index}] ${t.action}: ${t.ok ? t.summary : `FAIL (${t.code}) ${t.error}`} (${t.ms}ms)`);
          const parts = [header, ...lines];
          if (res.outline) parts.push('', res.outline);
          return { ...res, text: parts.join('\n') };
        } catch (err) {
          return formatErr('hb_batch', err);
        }
      },
    },

    // 9. hb_screenshot
    {
      name: 'hb_screenshot',
      description: 'Capture viewport, full page, or a specific element screenshot and return it inline as an image block (no temp read_image round-trip needed).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session: SESSION_PROP,
          carrier: CARRIER_PROP,
          ref: { type: 'string', description: 'Optional @eN ref to crop screenshot to one element.' },
          selector: { type: 'string', description: 'Optional CSS selector to crop screenshot to one element.' },
          fullPage: { type: 'boolean', description: 'Capture full scrollable page (default false).' },
          format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default "jpeg" for faster/lighter payload).' },
          quality: { type: 'number', description: 'JPEG quality 1-100 (default 80).' },
          savePath: { type: 'string', description: 'Optional local file path to also save the screenshot.' },
        },
      },
      output: makeOutput(),
      timeoutMs: 25_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        try {
          const a = args || {};
          const { key } = sessionKeyOf(a, exec);
          const carrier = resolveCarrier(key, a.carrier);
          if (carrier === 'logged_in') {
            const adapter = requireExtensionAdapter();
            await switchCarrierIfNeeded(key, 'logged_in');
            const res = await adapter.handleScreenshot(key, a);
            if (res?.ok !== false) sessionCarriers.set(key, 'logged_in');
            return res;
          }
          const page = await ensureCdpPage(a, exec, carrier);
          const { browser, sessionId } = page;
          const format = a.format === 'png' ? 'png' : 'jpeg';
          let clip;

          if (a.ref || a.selector) {
            const resolved = await resolveTarget(browser, sessionId, a);
            try {
              const r = await browser.send('Runtime.callFunctionOn', {
                objectId: resolved.objectId,
                returnByValue: true,
                functionDeclaration: `function () {
                  this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
                  const b = this.getBoundingClientRect();
                  let ox = 0, oy = 0;
                  let win = (this.ownerDocument || document).defaultView;
                  while (win && win !== window && win.frameElement) {
                    const fr = win.frameElement.getBoundingClientRect();
                    const cs = win.parent.getComputedStyle(win.frameElement);
                    ox += fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
                    oy += fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
                    win = win.parent;
                  }
                  return JSON.stringify({ x: b.left + ox, y: b.top + oy, width: Math.max(1, b.width), height: Math.max(1, b.height), scale: 1 });
                }`,
              }, { sessionId: resolved.sessionId, timeoutMs: 6000 });
              const parsed = JSON.parse(r.result?.value || 'null');
              if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y) && parsed.width > 0 && parsed.height > 0) {
                const oopifOffset = resolved.sessionId !== sessionId
                  ? await computeFrameViewportOffset(browser, sessionId, resolved.sessionId)
                  : { x: 0, y: 0 };
                let x = parsed.x + oopifOffset.x;
                let y = parsed.y + oopifOffset.y;
                if (a.fullPage) {
                  const scRes = await browser.send('Runtime.evaluate', {
                    expression: 'JSON.stringify({ sx: window.scrollX || 0, sy: window.scrollY || 0 })',
                    returnByValue: true,
                  }, { sessionId, timeoutMs: 3000 }).catch(() => null);
                  const sc = JSON.parse(scRes?.result?.value || '{}');
                  if (Number.isFinite(sc.sx)) x += sc.sx;
                  if (Number.isFinite(sc.sy)) y += sc.sy;
                }
                clip = {
                  x: Math.max(0, x),
                  y: Math.max(0, y),
                  width: parsed.width,
                  height: parsed.height,
                  scale: 1,
                };
              }
            } finally {
              await resolved.release();
            }
          }

          const capParams = {
            format,
            ...(format === 'jpeg' ? { quality: Math.max(20, Math.min(Number(a.quality) || 80, 100)) } : {}),
            fromSurface: true,
            captureBeyondViewport: Boolean(a.fullPage),
            ...(clip ? { clip } : {}),
          };

          // Headless/background Chrome pauses compositor frames on non-active tabs:
          // bringToFront wakes the compositor with zero OS focus steal.
          if (page.carrier !== 'personal') {
            await browser.send('Page.bringToFront', {}, { sessionId, timeoutMs: 3000 }).catch(() => {});
          }

          let cap;
          try {
            cap = await browser.send('Page.captureScreenshot', capParams, {
              sessionId,
              timeoutMs: page.carrier === 'personal' ? 6000 : 12_000,
            });
          } catch (err) {
            if (page.carrier === 'personal' && err instanceof HbError && err.code === 'CDP_TIMEOUT') {
              await browser.send('Page.bringToFront', {}, { sessionId, timeoutMs: 3000 }).catch(() => {});
              cap = await browser.send('Page.captureScreenshot', capParams, { sessionId, timeoutMs: 12_000 });
            } else {
              throw err;
            }
          }

          const buf = Buffer.from(cap.data || '', 'base64');
          if (a.savePath) {
            fs.mkdirSync(path.dirname(a.savePath), { recursive: true });
            fs.writeFileSync(a.savePath, buf);
          }

          let imageAttachment = null;
          if (attachments && typeof attachments.saveImage === 'function') {
            imageAttachment = await attachments.saveImage({
              data: new Uint8Array(buf),
              mediaType: format === 'png' ? 'image/png' : 'image/jpeg',
              name: `hb-shot-${Date.now()}.${format === 'png' ? 'png' : 'jpg'}`,
            });
          } else if (!a.savePath) {
            const fallbackDir = path.join(os.homedir(), '.dsh', 'tmp', 'hb-screenshots');
            fs.mkdirSync(fallbackDir, { recursive: true });
            const outPath = path.join(fallbackDir, `hb-${Date.now()}.${format === 'png' ? 'png' : 'jpg'}`);
            fs.writeFileSync(outPath, buf);
            return { ok: true, bytes: buf.length, path: outPath, text: `Captured ${format} (${buf.length}B) -> ${outPath}` };
          }

          return {
            ok: true,
            bytes: buf.length,
            ...(a.savePath ? { path: a.savePath } : {}),
            ...(imageAttachment ? { image: imageAttachment } : {}),
            text: `Captured ${format} (${buf.length}B)${a.savePath ? ` saved to ${a.savePath}` : ''}.`,
          };
        } catch (err) {
          return formatErr('hb_screenshot', err);
        }
      },
    },
  ];

  // Wrap every tool's execute() to guarantee lossless-JSON output accepted by DSH's ToolExecutionPipeline,
  // per-session serialization, and idle cleanup (without letting `hb_session(status)` reset `"default"`'s timer!).
  const queues = new Map();
  const timers = new Map();

  const disposeTimers = () => {
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
  };
  if (Array.isArray(disposers)) {
    disposers.push(disposeTimers);
  }

  const wrapped = defs.map((def) => ({
    ...def,
    async execute(args, exec) {
      // Read-only status MUST NOT reset "default" session's idle timer or serialize behind it
      if (def.name === 'hb_session' && args?.action === 'status') {
        return sanitizeLosslessJson(await def.execute(args, exec));
      }

      const { key } = sessionKeyOf(args, exec);
      clearTimeout(timers.get(key));
      timers.delete(key);
      const pending = (queues.get(key) || Promise.resolve()).catch(() => {}).then(() => def.execute(args, exec));
      queues.set(key, pending);
      try {
        return sanitizeLosslessJson(await pending);
      } finally {
        if (queues.get(key) === pending) {
          queues.delete(key);
          if (manager.contexts.has(key)) {
            const timer = setTimeout(() => {
              timers.delete(key);
              const closing = manager.closeSession(key)
                .then(() => { sessionCarriers.delete(key); })
                .catch((err) => manager.log(err.message));
              queues.set(key, closing);
              closing.finally(() => {
                if (queues.get(key) === closing) queues.delete(key);
              });
            }, manager.idleMs);
            timers.set(key, timer.unref());
          }
        }
      }
    },
  }));

  wrapped.disposeTimers = disposeTimers;
  return wrapped;
}
