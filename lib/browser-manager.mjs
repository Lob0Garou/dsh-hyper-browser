/**
 * 3-Tier multi-carrier browser manager for dsh-hyper-browser.
 *
 * Tiers & Carriers:
 * - Tier 1 `background` (default, alias `dedicated`, port 9229, `~/.dsh/chrome-cdp`):
 *     Headless stealth Chrome (`--headless=new --no-startup-window`, `--disable-extensions`,
 *     non-headless Chrome UA, zero UI/popups).
 * - Tier 1B `isolated`:
 *     Ephemeral incognito `BrowserContext` inside `background` Chrome (<15ms, multi-account A/B).
 * - Tier 2 `logged_in` (alias `personal`, port 37086):
 *     User's live logged-in Chrome via `ExtensionBridge` + `ExtensionAdapter` (`ws://127.0.0.1:37086/chrome/ws`,
 *     zero Chrome approval modals, auto-detaches when idle/closed).
 *     Raw CDP port 9222 (`DevToolsActivePort`) is HARD-DISABLED by default (`allowLegacyPersonalCdp: false`).
 * - Tier 3 `new_browser` (aliases `window`, `headed`, port 9230, `~/.dsh/chrome-window`):
 *     Independent visible Chrome window (`headless: false`, normal 1366x900 window,
 *     `--disable-extensions`, zero modal, zero automation banner).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CdpBrowser, HbError } from './cdp-client.mjs';

export const DEFAULT_BACKGROUND_PORT = 9229;
export const DEFAULT_WINDOW_PORT = 9230;
const DEFAULT_EXTENSION_PORT = 37086;

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * Normalize carrier name / legacy alias to one of the canonical 3-tier values:
 * 'background' | 'logged_in' | 'new_browser' | 'isolated'
 */
export function normalizeCarrier(raw, fallback = 'background') {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'background' || val === 'dedicated') return 'background';
  if (val === 'logged_in' || val === 'personal') return 'logged_in';
  if (val === 'new_browser' || val === 'window' || val === 'headed') return 'new_browser';
  if (val === 'isolated') return 'isolated';
  if (fallback && fallback !== raw) return normalizeCarrier(fallback, 'background');
  return 'background';
}

export function findChromeExecutable() {
  if (process.env.HB_CHROME_PATH && fs.existsSync(process.env.HB_CHROME_PATH)) {
    return process.env.HB_CHROME_PATH;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) {
      candidates.push(
        path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * Detect installed Chrome version fast from executable sibling directory (zero subprocess cost).
 */
export function detectChromeVersionFromExecutable(exePath) {
  try {
    if (!exePath) return null;
    const dir = path.dirname(exePath);
    const entries = fs.readdirSync(dir);
    const versions = entries
      .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 4; i += 1) {
          if (pa[i] !== pb[i]) return pb[i] - pa[i];
        }
        return 0;
      });
    if (versions.length > 0) {
      return {
        full: versions[0],
        major: versions[0].split('.')[0],
      };
    }
  } catch {}
  return null;
}

export function buildStealthUserAgent(major = '136') {
  const m = String(major || '136').replace(/[^\d]/g, '') || '136';
  if (process.platform === 'darwin') {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`;
  }
  if (process.platform === 'linux') {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`;
}

export function readPersonalDevToolsPort() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = process.platform === 'win32'
    ? [
        path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
        path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
        path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'DevToolsActivePort'),
      ]
    : process.platform === 'darwin'
      ? [path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort')]
      : [path.join(os.homedir(), '.config', 'google-chrome', 'DevToolsActivePort')];

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const port = Number(lines[0]);
      const wsPath = lines[1];
      if (Number.isInteger(port) && port > 0 && wsPath && wsPath.startsWith('/')) {
        return { port, wsUrl: `ws://127.0.0.1:${port}${wsPath}`, file };
      }
    } catch {}
  }
  return null;
}

async function probeHttpVersion(port, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (typeof data?.webSocketDebuggerUrl === 'string') {
      const rawUa = typeof data['User-Agent'] === 'string' ? data['User-Agent'] : '';
      const rawBrowser = typeof data.Browser === 'string' ? data.Browser : 'Chrome';
      const verMatch = rawBrowser.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/) || rawUa.match(/(?:Headless)?Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
      const major = verMatch ? verMatch[1] : null;
      const stealthUa = rawUa
        ? rawUa.replace(/HeadlessChrome\//g, 'Chrome/')
        : buildStealthUserAgent(major || '136');
      return {
        port,
        wsUrl: data.webSocketDebuggerUrl,
        browser: rawBrowser,
        chromeVersion: verMatch ? verMatch[0] : null,
        chromeMajorVersion: major,
        stealthUserAgent: stealthUa,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class BrowserManager {
  constructor(config = {}) {
    this.standalone = config.standalone === true;
    this.idleMs = Number(config.idleMs) || 15 * 60_000;
    this.defaultCarrier = normalizeCarrier(config.defaultCarrier, 'background');
    this.dedicatedPort = Number(config.dedicatedPort ?? config.backgroundPort) || DEFAULT_BACKGROUND_PORT;
    this.dedicatedProfile = config.dedicatedProfile || config.backgroundProfile || path.join(dshHome(), 'chrome-cdp');
    this.windowPort = Number(config.windowPort) || DEFAULT_WINDOW_PORT;
    this.windowProfile = config.windowProfile || path.join(dshHome(), 'chrome-window');
    this.defaultHeadless = config.headless !== false;
    this.allowLegacyPersonalCdp = config.allowLegacyPersonalCdp === true;
    this.downloadDir = config.downloadDir || path.join(dshHome(), 'tmp', 'hb-downloads');
    this.log = config.log || (() => {});

    this.extensionBridge = config.extensionBridge || null;
    this.extensionAdapter = config.extensionAdapter || null;
    this.extensionPort = config.extensionPort !== undefined && config.extensionPort !== null
      ? Number(config.extensionPort)
      : DEFAULT_EXTENSION_PORT;

    /** @type {number} cooldown timestamp for legacy personal CDP */
    this.personalRetryAt = 0;

    /** @type {Map<string, CdpBrowser>} browser slot ('background' | 'new_browser' | 'personal') -> CdpBrowser */
    this.browsers = new Map();
    /** @type {Map<string, Promise<CdpBrowser>>} in-flight connect deduplication */
    this._connecting = new Map();
    /** @type {Map<string, { carrier: string, requestedCarrier: string, targetId?: string, sessionId?: string, browserContextId?: string, owned: Set<string> }>} */
    this.contexts = new Map();
    this.activeContextName = 'default';
    this.spawnedPids = new Set();
    /** @type {Map<string, string[]>} browser slot -> last launch args */
    this.launchArgs = new Map();
  }

  attachExtension({ bridge = null, adapter = null, port = undefined } = {}) {
    if (bridge) this.extensionBridge = bridge;
    if (adapter) this.extensionAdapter = adapter;
    if (port !== undefined && port !== null) this.extensionPort = Number(port);
  }

  _browserSlotFor(carrier) {
    const norm = normalizeCarrier(carrier, this.defaultCarrier);
    if (norm === 'new_browser') return 'new_browser';
    if (norm === 'logged_in') return 'personal';
    return 'background';
  }

  async ensureCarrier(carrier = this.defaultCarrier, opts = {}) {
    const slot = this._browserSlotFor(carrier);
    if (slot === 'personal' && !this.allowLegacyPersonalCdp) {
      throw new HbError(
        'LEGACY_9222_DISABLED',
        `Raw CDP port 9222 (DevToolsActivePort) is disabled by default. Use carrier="logged_in" via the extension bridge (port ${this.extensionPort}) instead.`,
      );
    }

    const existing = this.browsers.get(slot);
    if (existing?.isOpen) return existing;

    const inflight = this._connecting.get(slot);
    if (inflight) return inflight;

    if (slot === 'personal' && Date.now() < this.personalRetryAt) {
      throw new HbError('PERSONAL_COOLDOWN', 'Legacy personal Chrome CDP unavailable. Use carrier="logged_in" or retry after one minute.');
    }

    const promise = this._connectCarrier(slot, opts).catch((err) => {
      if (slot === 'personal') this.personalRetryAt = Date.now() + 60_000;
      throw err;
    }).finally(() => {
      if (this._connecting.get(slot) === promise) this._connecting.delete(slot);
    });
    this._connecting.set(slot, promise);
    return promise;
  }

  async _connectCarrier(slot, opts = {}) {
    const existing = this.browsers.get(slot);
    if (existing?.isOpen) return existing;

    if (slot === 'personal') {
      if (!this.allowLegacyPersonalCdp) {
        throw new HbError(
          'LEGACY_9222_DISABLED',
          `Raw CDP port 9222 (DevToolsActivePort) is disabled by default. Use carrier="logged_in" via the extension bridge (port ${this.extensionPort}).`,
        );
      }
      const discovered = readPersonalDevToolsPort();
      if (!discovered) {
        throw new HbError(
          'PERSONAL_CHROME_UNAVAILABLE',
          'Legacy personal Chrome DevToolsActivePort not found. Use carrier="logged_in" (extension bridge) or carrier="background".',
        );
      }
      const browser = new CdpBrowser(discovered.wsUrl, {
        carrier: 'personal',
        port: discovered.port,
        log: this.log,
      });
      await browser.connect(opts.timeoutMs || 25_000);
      browser.on('disconnected', () => {
        if (this.browsers.get('personal') === browser) this.browsers.delete('personal');
      });
      this.browsers.set('personal', browser);
      return browser;
    }

    if (slot === 'new_browser') {
      const port = Number(opts.port) || this.windowPort;
      let endpoint = await probeHttpVersion(port, 1200);
      if (!endpoint) {
        endpoint = await this._launchChrome({
          slot: 'new_browser',
          port,
          headless: false,
          profileDir: opts.profileDir || this.windowProfile,
        });
      }
      const browser = new CdpBrowser(endpoint.wsUrl, {
        carrier: 'new_browser',
        port: endpoint.port,
        stealthUserAgent: endpoint.stealthUserAgent,
        chromeVersion: endpoint.chromeVersion,
        chromeMajorVersion: endpoint.chromeMajorVersion,
        log: this.log,
      });
      await browser.connect(10_000);
      browser.on('disconnected', () => {
        if (this.browsers.get('new_browser') === browser) this.browsers.delete('new_browser');
      });
      this.browsers.set('new_browser', browser);
      fs.mkdirSync(this.downloadDir, { recursive: true });
      await browser.ensureDownloads(this.downloadDir);
      return browser;
    }

    // Tier 1: background carrier (default port 9229, headless stealth Chrome)
    const port = Number(opts.port) || this.dedicatedPort;
    let endpoint = await probeHttpVersion(port, 1200);
    if (!endpoint) {
      endpoint = await this._launchChrome({
        slot: 'background',
        port,
        headless: opts.headless ?? this.defaultHeadless,
        profileDir: opts.profileDir || this.dedicatedProfile,
      });
    }
    const browser = new CdpBrowser(endpoint.wsUrl, {
      carrier: 'background',
      port: endpoint.port,
      stealthUserAgent: endpoint.stealthUserAgent,
      chromeVersion: endpoint.chromeVersion,
      chromeMajorVersion: endpoint.chromeMajorVersion,
      log: this.log,
    });
    await browser.connect(10_000);
    browser.on('disconnected', () => {
      if (this.browsers.get('background') === browser) this.browsers.delete('background');
    });
    this.browsers.set('background', browser);
    fs.mkdirSync(this.downloadDir, { recursive: true });
    await browser.ensureDownloads(this.downloadDir);
    return browser;
  }

  async _launchChrome({ slot, port, headless, profileDir }) {
    const exe = findChromeExecutable();
    if (!exe) {
      throw new HbError('CHROME_NOT_FOUND', 'Chrome/Edge/Brave executable not found. Set HB_CHROME_PATH.');
    }
    fs.mkdirSync(profileDir, { recursive: true });

    const detectedVer = detectChromeVersionFromExecutable(exe);
    const stealthUa = buildStealthUserAgent(detectedVer?.major || '136');

    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--disable-extensions',
      '--disable-blink-features=AutomationControlled',
      '--disable-infobars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=PasswordManagerOnboarding,PasswordLeakDetection',
      '--window-size=1366,900',
    ];

    if (slot === 'new_browser') {
      // Tier 3: visible Chrome window — NO headless, NO off-screen position, NO --enable-automation
      args.push('about:blank');
    } else if (headless) {
      // Tier 1: stealth headless Chrome — non-headless UA + zero startup window
      args.push(`--user-agent=${stealthUa}`, '--headless=new', '--no-startup-window');
    } else {
      args.push('about:blank');
    }

    this.launchArgs.set(slot, [...args]);

    const child = spawn(exe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: slot === 'new_browser' ? false : Boolean(headless),
    });
    child.unref();
    if (child.pid) this.spawnedPids.add(child.pid);

    const deadline = Date.now() + 18_000;
    while (Date.now() < deadline) {
      const ep = await probeHttpVersion(port, 800);
      if (ep) return ep;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new HbError(
      'CHROME_LAUNCH_TIMEOUT',
      `Chrome (${slot}) started on port ${port} with profile ${profileDir} but CDP endpoint did not become ready within 18s.`,
    );
  }

  /**
   * List open tabs on a CDP carrier without auto-launching Chrome if it is not running.
   */
  async listTabs(name, carrier) {
    const current = this.contexts.get(name);
    const requested = normalizeCarrier(carrier || current?.requestedCarrier || this.defaultCarrier);
    const slot = this._browserSlotFor(requested);
    if (slot === 'background' || slot === 'new_browser') {
      const port = slot === 'new_browser' ? this.windowPort : this.dedicatedPort;
      if (!this.browsers.get(slot)?.isOpen && !this._connecting.has(slot) && !(await probeHttpVersion(port, 500))) {
        return [];
      }
    }
    const ctx = await this.tabContext(name, requested);
    return (await ctx.browser.listTargets()).map((t) => ({
      targetId: t.targetId,
      title: t.title,
      url: t.url,
      current: t.targetId === ctx.targetId,
    }));
  }

  async tabContext(name, carrier) {
    const current = this.contexts.get(name);
    const requestedCarrier = normalizeCarrier(carrier || current?.requestedCarrier || this.defaultCarrier);
    const browser = await this.ensureCarrier(requestedCarrier);
    const bound = current?.requestedCarrier === requestedCarrier ? current : null;
    return { ...bound, name, browser, requestedCarrier, carrier: browser.carrier };
  }

  /**
   * Resolve or create a bound page session for a logical session name.
   * Supports CDP carriers: 'background', 'isolated', 'new_browser' (and legacy 'personal' only when opted in).
   */
  async ensurePage(name = 'default', opts = {}) {
    const previous = this.contexts.get(name);
    const requestedCarrier = normalizeCarrier(opts.carrier || previous?.requestedCarrier || this.defaultCarrier);
    const slot = this._browserSlotFor(requestedCarrier);

    if (!previous && !opts.targetId && !opts.newTab && !opts.navigation && !opts.adoptUrl && !this.standalone) {
      throw new HbError('TAB_NOT_FOUND', 'Navigate first or select an existing tab.');
    }

    const browser = await this.ensureCarrier(requestedCarrier, opts);
    if (previous && previous.requestedCarrier !== requestedCarrier) {
      await this.closeSession(name);
    }

    const current = this.contexts.get(name);
    if (current && !opts.newTab && !opts.targetId && browser.sessions.has(current.sessionId)) {
      return { browser, ...current, name };
    }

    const owned = current?.owned || new Set();
    let browserContextId = current?.browserContextId;
    let targetId = opts.targetId;
    let created = false;
    try {
      if (requestedCarrier === 'isolated' && !browserContextId) {
        if (targetId) throw new HbError('INVALID_ARGS', 'Open the isolated session first.');
        ({ browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true }));
      }
      if (this.standalone && !targetId && (requestedCarrier === 'background' || requestedCarrier === 'new_browser')) {
        targetId = (await browser.listTargets()).find((t) => !t.url?.startsWith('devtools:'))?.targetId;
      }
      if (!targetId && !opts.newTab && owned.size) {
        const live = new Set((await browser.listTargets()).map((t) => t.targetId));
        for (const id of owned) if (!live.has(id)) owned.delete(id);
        targetId = [...owned].at(-1);
      }
      // For visible Tier 3 new_browser, adopt the initial unowned about:blank tab so we don't leave a stray empty tab
      if (!targetId && !opts.newTab && slot === 'new_browser') {
        const claimed = new Set();
        for (const rec of this.contexts.values()) {
          if (rec.carrier !== 'new_browser') continue;
          if (rec.targetId) claimed.add(rec.targetId);
          for (const id of rec.owned || []) claimed.add(id);
        }
        const blank = (await browser.listTargets()).find(
          (t) => !claimed.has(t.targetId) && (!t.url || t.url === 'about:blank'),
        );
        if (blank) {
          targetId = blank.targetId;
          owned.add(targetId);
        }
      }
      if (!targetId && slot === 'personal' && !opts.newTab && opts.adoptUrl) {
        targetId = (await browser.listTargets()).find((t) => t.url?.includes(opts.adoptUrl))?.targetId;
        if (!targetId) throw new HbError('TAB_NOT_FOUND', 'No matching personal tab. Choose a tab explicitly.');
      }
      if (!targetId && !opts.newTab && slot === 'personal' && !opts.navigation && !this.standalone) {
        throw new HbError('TAB_NOT_FOUND', 'Use list_tabs and switch_tab to select a personal tab.');
      }
      if (!targetId && !opts.newTab && !opts.navigation && !this.standalone) {
        throw new HbError('TAB_NOT_FOUND', 'Navigate first or select an existing tab.');
      }
      if (!targetId) {
        ({ targetId } = await browser.send('Target.createTarget', {
          url: opts.url || 'about:blank',
          background: slot !== 'new_browser',
          browserContextId,
        }));
        created = true;
      }
      const sessionId = await browser.attachTarget(targetId);
      if (created) owned.add(targetId);
      const record = { carrier: slot, requestedCarrier, targetId, sessionId, browserContextId, owned };
      this.contexts.set(name, record);
      this.activeContextName = name;
      return { browser, ...record, name };
    } catch (err) {
      if (browserContextId && !current?.browserContextId) {
        await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      } else if (created) {
        await browser.send('Target.closeTarget', { targetId }).catch(() => {});
      }
      throw err;
    }
  }

  async resolveTargetId(browser, targetIdOrPrefix) {
    const raw = String(targetIdOrPrefix || '').trim();
    if (!raw) throw new HbError('INVALID_ARGS', 'targetId is required.');
    const targets = await browser.listTargets();
    const exact = targets.find((t) => t.targetId === raw);
    if (exact) return exact.targetId;
    const upper = raw.toUpperCase();
    const matches = targets.filter((t) => t.targetId.toUpperCase().startsWith(upper));
    if (matches.length === 1) return matches[0].targetId;
    if (matches.length > 1) {
      throw new HbError(
        'AMBIGUOUS_TAB_ID',
        `Prefix "${raw}" matches ${matches.length} tabs: ${matches.map((m) => m.targetId).join(', ')}. Pass the full targetId.`,
      );
    }
    const openSummary = targets.slice(0, 10).map((t) => `${t.targetId} (${t.title || t.url || 'blank'})`).join('; ');
    throw new HbError(
      'TAB_NOT_FOUND',
      `No open tab matched targetId "${raw}". Open tabs: ${openSummary || '(none)'}`,
    );
  }

  async switchTab(name, targetId, { carrier } = {}) {
    const ctx = await this.tabContext(name, carrier);
    const id = await this.resolveTargetId(ctx.browser, targetId);
    if (ctx.browserContextId && !ctx.owned.has(id)) {
      throw new HbError('INVALID_ARGS', 'Select a tab in this isolated session.');
    }
    return this.ensurePage(name, { carrier: ctx.requestedCarrier, targetId: id });
  }

  async newTab(name, url = 'about:blank', { carrier } = {}) {
    return this.ensurePage(name, { carrier, url, newTab: true });
  }

  async closeTab(name, targetId, { carrier } = {}) {
    if (!targetId && !this.contexts.has(name)) return { closed: false };
    const ctx = await this.tabContext(name, carrier);
    const id = targetId ? await this.resolveTargetId(ctx.browser, targetId) : ctx.targetId;
    if (!id) return { closed: false };
    await ctx.browser.send('Target.closeTarget', { targetId: id }).catch(() => {});
    for (const record of this.contexts.values()) {
      if (record.carrier !== ctx.carrier) continue;
      record.owned.delete(id);
      if (record.targetId === id) record.targetId = record.sessionId = undefined;
    }
    return { closed: id };
  }

  async closeSession(name) {
    const record = this.contexts.get(name);
    if (!record) return { closed: false };
    const browser = this.browsers.get(record.carrier);
    if (browser?.isOpen) {
      if (record.browserContextId) {
        await browser.send('Target.disposeBrowserContext', { browserContextId: record.browserContextId }).catch(() => {});
      } else if (record.owned.size) {
        const live = new Set((await browser.listTargets().catch(() => [])).map((t) => t.targetId));
        await Promise.all(
          [...record.owned]
            .filter((id) => live.has(id))
            .map((targetId) => browser.send('Target.closeTarget', { targetId }).catch(() => {})),
        );
      }
    }
    this.contexts.delete(name);
    return { closed: true, session: name };
  }

  /**
   * Legacy cookie sync over raw CDP port 9222.
   * Disabled by default (`allowLegacyPersonalCdp: false`) — use `carrier: "logged_in"` directly instead.
   */
  async syncCookies({ fromCarrier = 'logged_in', toSession = 'default', domains = [] } = {}) {
    const normFrom = normalizeCarrier(fromCarrier, 'logged_in');
    if (normFrom === 'logged_in' && !this.allowLegacyPersonalCdp) {
      return {
        ok: false,
        code: 'LEGACY_9222_DISABLED',
        error: 'Raw CDP port 9222 cookie sync is disabled by default.',
        text: '[hb_session:LEGACY_9222_DISABLED] Raw CDP port 9222 (DevToolsActivePort) is disabled so Chrome never shows blocking approval modals. Use carrier="logged_in" directly on hb_navigate / hb_snapshot / hb_click — it operates your live logged-in Chrome via the extension bridge with zero approval prompts.',
      };
    }

    const src = await this.ensureCarrier(normFrom);
    const dst = await this.ensurePage(toSession, { navigation: true });
    const srcTargets = await src.listTargets();
    const first = srcTargets.find((t) => /^https?:\/\//i.test(t.url || '')) || srcTargets[0];
    if (!first) throw new HbError('NO_SOURCE_TAB', `No open tab in ${normFrom} browser to read cookies from.`);
    const srcSession = await src.attachTarget(first.targetId);
    const { cookies = [] } = await src.send('Storage.getCookies', {}, { sessionId: srcSession });

    const normDomains = (Array.isArray(domains) ? domains : [domains])
      .map((d) => String(d || '').trim().toLowerCase().replace(/^\./, ''))
      .filter(Boolean);

    const matched = normDomains.length === 0
      ? cookies
      : cookies.filter((c) => {
          const cd = String(c.domain || '').toLowerCase().replace(/^\./, '');
          return normDomains.some((d) => cd === d || cd.endsWith(`.${d}`));
        });

    if (matched.length === 0) {
      return { ok: true, copied: 0, matchedDomains: normDomains };
    }

    const sanitized = matched.map((c) => {
      const out = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
      };
      if (c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite)) out.sameSite = c.sameSite;
      if (typeof c.expires === 'number' && c.expires > 0) out.expires = c.expires;
      return out;
    });

    await dst.browser.send('Storage.setCookies', {
      cookies: sanitized,
      ...(dst.browserContextId ? { browserContextId: dst.browserContextId } : {}),
    }, { sessionId: dst.sessionId });

    return { ok: true, copied: sanitized.length, domains: [...new Set(sanitized.map((c) => c.domain))] };
  }

  async status(ownerPrefix = '') {
    const [bgProbe, winProbe] = await Promise.all([
      probeHttpVersion(this.dedicatedPort, 800),
      probeHttpVersion(this.windowPort, 800),
    ]);

    const bridgeStatus = this.extensionBridge?.getStatus?.() || null;
    const bridgeConnected = Boolean(this.extensionBridge?.isConnected?.());

    const sessions = [];
    for (const [name, c] of this.contexts.entries()) {
      if (ownerPrefix) {
        if (!name.startsWith(ownerPrefix)) continue;
        sessions.push({
          name: name.slice(ownerPrefix.length),
          carrier: c.requestedCarrier,
          targetId: c.targetId || null,
          isolated: Boolean(c.browserContextId),
        });
      } else {
        sessions.push({
          name,
          carrier: c.requestedCarrier,
          targetId: c.targetId || null,
          isolated: Boolean(c.browserContextId),
        });
      }
    }

    const extSessions = this.extensionAdapter?.getActiveSessions?.(ownerPrefix) || [];
    for (const s of extSessions) {
      sessions.push({
        name: s.name,
        carrier: 'logged_in',
        targetId: s.targetId ?? null,
        isolated: false,
      });
    }

    return {
      defaultCarrier: this.defaultCarrier,
      background: {
        port: this.dedicatedPort,
        running: Boolean(bgProbe),
        connected: Boolean(this.browsers.get('background')?.isOpen),
        browser: bgProbe?.browser || null,
        profile: this.dedicatedProfile,
        headless: true,
      },
      logged_in: {
        transport: 'extension-bridge',
        port: bridgeStatus?.port ?? this.extensionPort,
        connected: bridgeConnected,
        extensionVersion: bridgeStatus?.extension_version ?? null,
        zeroApprovalModal: true,
        legacyCdp9222Disabled: !this.allowLegacyPersonalCdp,
      },
      new_browser: {
        port: this.windowPort,
        running: Boolean(winProbe),
        connected: Boolean(this.browsers.get('new_browser')?.isOpen),
        browser: winProbe?.browser || null,
        profile: this.windowProfile,
        headless: false,
      },
      sessions,
    };
  }

  dispose() {
    for (const browser of this.browsers.values()) {
      try { browser.close(); } catch {}
    }
    this.browsers.clear();
    this._connecting.clear();
    this.contexts.clear();
  }
}
