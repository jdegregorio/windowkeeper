import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(ROOT_DIR, 'extension');
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (reqUrl.pathname === '/_favicon/') {
        // Serve tiny valid 1x1 PNG for favicon requests
        const png1x1 = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
          'base64'
        );
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(png1x1);
        return;
      }
      const rel = reqUrl.pathname.replace(/^\/+/, '');
      const fullPath = path.join(EXT_DIR, rel);
      if (!fullPath.startsWith(EXT_DIR) || !fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function launchHeadlessChrome() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-chrome-test-'));
  const proc = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome CDP: ${stderr}`)), 12000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  // Get first page target WebSocket
  const httpBase = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  const targets = await fetch(`${httpBase}/json/list`).then((r) => r.json());
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const events = [];

  ws.addEventListener('message', (ev) => {
    const data = JSON.parse(ev.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    } else if (data.method) {
      events.push(data);
    }
  });

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expr) {
    const res = await send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async function close() {
    try { ws.close(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  return { send, evaluate, events, close };
}

function buildMockChromeScript(origin) {
  return `
    window.__wkMessages = [];
    const now = Date.now();
    window.__wkState = {
      currentWindowId: 101,
      extensionId: 'mplhohaeppgodnbgehkfnfioddbcingd',
      settings: {
        recoveryMode: 'banner',
        trackingScope: 'all',
        autoPruneUnnamedDays: 7,
        maxSnapshots: 30,
        snapshotIntervalMinutes: 15,
        restoreWindowBounds: true,
      },
      meta: {
        lastSyncAt: now - 5000,
        bridge: { connected: true, hostVersion: '1.0.0', chromeRunning: true, lastError: null },
      },
      records: [
        {
          id: 'rec_lost',
          name: 'Frontend Sprint',
          lastSyncedNativeName: 'Frontend Sprint',
          status: 'name_lost',
          nameLost: true,
          pinned: true,
          recoveryDismissed: false,
          liveWindowId: 101,
          focused: true,
          activeTabIndex: 0,
          lastSeenAt: now - 3000,
          tabs: [
            { url: 'https://github.com/org/ui', title: 'UI Repo — Pull Requests', pinned: true, active: true, groupKey: null },
            { url: 'https://linear.app/sprint', title: 'Sprint Board', pinned: false, active: false, groupKey: 'g_1' },
            { url: 'https://figma.com/file/abc', title: 'Design Spec', pinned: false, active: false, groupKey: 'g_1' },
            { url: 'https://developer.chrome.com/docs', title: 'Chrome Extensions Docs', pinned: false, active: false, groupKey: 'g_2' },
          ],
          tabGroups: [
            { key: 'g_1', title: 'Active Work', color: 'blue', collapsed: false },
            { key: 'g_2', title: 'Docs', color: 'green', collapsed: true },
          ],
        },
        {
          id: 'rec_missing_1',
          name: 'Q4 Taxes & Banking',
          status: 'missing',
          pinned: false,
          recoveryDismissed: false,
          liveWindowId: null,
          activeTabIndex: 0,
          lastSeenAt: now - 3600_000,
          closedAt: now - 3600_000,
          tabs: [
            { url: 'https://irs.gov/', title: 'IRS Home', pinned: false, active: true, groupKey: null },
            { url: 'https://sheets.google.com/taxes', title: 'Tax Worksheet 2026', pinned: false, active: false, groupKey: 'g_9' },
          ],
          tabGroups: [
            { key: 'g_9', title: 'Receipts', color: 'orange', collapsed: false },
          ],
        },
        {
          id: 'rec_closed_2',
          name: 'Weekend Trip',
          status: 'closed',
          pinned: false,
          recoveryDismissed: false,
          liveWindowId: null,
          activeTabIndex: 0,
          lastSeenAt: now - 7200_000,
          closedAt: now - 7200_000,
          tabs: [
            { url: 'https://maps.google.com/', title: 'Tahoe Map', pinned: false, active: true, groupKey: null },
          ],
          tabGroups: [],
        },
        {
          id: 'rec_open_unnamed',
          name: '',
          status: 'open',
          pinned: false,
          recoveryDismissed: false,
          liveWindowId: 102,
          activeTabIndex: 0,
          lastSeenAt: now - 1000,
          tabs: [
            { url: 'https://news.ycombinator.com/', title: 'Hacker News', pinned: false, active: true, groupKey: null },
          ],
          tabGroups: [],
        },
      ],
      snapshots: [
        {
          id: 'snap_1',
          label: 'Before Restart',
          kind: 'auto_restart',
          createdAt: now - 3700_000,
          windowCount: 2,
          namedCount: 2,
          totalTabs: 6,
          windows: [
            { id: 'rec_lost', name: 'Frontend Sprint', tabs: [{ url: 'https://github.com/org/ui', title: 'UI Repo' }], tabGroups: [{ key: 'g_1', title: 'Active Work', color: 'blue' }] },
            { id: 'rec_missing_1', name: 'Q4 Taxes & Banking', tabs: [{ url: 'https://irs.gov/', title: 'IRS' }], tabGroups: [] },
          ],
        },
      ],
    };

    window.chrome = {
      runtime: {
        id: 'mplhohaeppgodnbgehkfnfioddbcingd',
        lastError: null,
        getURL(p) { return '${origin}' + (p.startsWith('/') ? p : '/' + p); },
        sendMessage(msg, cb) {
          window.__wkMessages.push(msg);
          const s = window.__wkState;
          if (msg.type === 'GET_STATE' || msg.type === 'SYNC_NOW') {
            cb({ ok: true, ...structuredClone(s) });
          } else if (msg.type === 'RENAME_RECORD') {
            const rec = s.records.find((r) => r.id === msg.recordId);
            if (rec) {
              rec.name = (msg.name || '').trim();
              rec.status = rec.liveWindowId ? 'open' : rec.status;
              rec.nameLost = false;
            }
            cb({ ok: true, record: structuredClone(rec), nativeSynced: true });
          } else if (msg.type === 'REAPPLY_ALL_LOST_NAMES') {
            let n = 0;
            s.records.forEach((r) => {
              if (r.status === 'name_lost') { r.status = 'open'; r.nameLost = false; n++; }
            });
            cb({ ok: true, restoredCount: n });
          } else if (msg.type === 'RELAUNCH_RECORDS') {
            let n = 0;
            (msg.recordIds || []).forEach((id) => {
              const r = s.records.find((x) => x.id === id);
              if (r) { r.status = 'open'; r.liveWindowId = 300 + n; n++; }
            });
            cb({ ok: true, launchedCount: n });
          } else if (msg.type === 'RELAUNCH_RECORD') {
            const r = s.records.find((x) => x.id === msg.recordId);
            if (r) { r.status = 'open'; r.liveWindowId = 400; }
            cb({ ok: true, windowId: 400, nativeSynced: true });
          } else if (msg.type === 'TOGGLE_PIN_RECORD') {
            const r = s.records.find((x) => x.id === msg.recordId);
            if (r) r.pinned = !r.pinned;
            cb({ ok: true, pinned: Boolean(r?.pinned) });
          } else if (msg.type === 'TAKE_SNAPSHOT') {
            const snap = { id: 'snap_' + Date.now(), label: msg.label || 'Manual Snapshot', kind: 'manual', createdAt: Date.now(), windowCount: 2, totalTabs: 5, windows: [] };
            s.snapshots.unshift(snap);
            cb({ ok: true, created: true, snapshot: snap });
          } else if (msg.type === 'UPDATE_SETTINGS') {
            s.settings = { ...s.settings, ...msg.patch };
            cb({ ok: true, settings: structuredClone(s.settings) });
          } else if (msg.type === 'TEST_NATIVE_BRIDGE') {
            cb({ ok: true, bridge: s.meta.bridge, detectedChromeWindows: 2 });
          } else {
            cb({ ok: true });
          }
        },
      },
      storage: {
        onChanged: { addListener() {}, removeListener() {} },
      },
      tabs: {
        create(opts) { window.__wkCreatedTabs = (window.__wkCreatedTabs || []).concat(opts); },
      },
    };
  `;
}

test('Headless Chrome UI E2E: Popup & Full Dashboard render cleanly, zero errors, full interactions', async () => {
  const { server, port } = await startStaticServer();
  const origin = `http://127.0.0.1:${port}`;
  const chrome = await launchHeadlessChrome();

  try {
    await chrome.send('Page.enable');
    await chrome.send('Runtime.enable');
    await chrome.send('Emulation.setDeviceMetricsOverride', {
      width: 452,
      height: 600,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildMockChromeScript(origin),
    });

    await chrome.send('Page.navigate', { url: `${origin}/popup/popup.html` });
    await new Promise((r) => setTimeout(r, 450));

    // Check zero uncaught exceptions or console errors
    const errors = chrome.events.filter(
      (e) =>
        e.method === 'Runtime.exceptionThrown' ||
        (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error')
    );
    assert.equal(errors.length, 0, `Unexpected browser errors: ${JSON.stringify(errors)}`);

    // Check layout: no horizontal overflow in 452px popup
    const metrics = await chrome.evaluate(`({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      cardCount: document.querySelectorAll('.win-card').length,
      bannerVisible: !document.getElementById('recoveryBanner').classList.contains('hidden'),
      bridgeText: document.getElementById('bridgeStatusText').textContent,
      installCmd: document.getElementById('settingsInstallCmd').textContent,
    })`);
    assert.ok(metrics.scrollW <= metrics.clientW, `Horizontal overflow detected: ${metrics.scrollW} > ${metrics.clientW}`);
    assert.equal(metrics.cardCount, 4);
    assert.equal(metrics.bannerVisible, true);
    assert.equal(metrics.bridgeText, 'Native Sync');

    // Expand card 1 and verify Tab Groups + tabs render
    await chrome.evaluate(`document.querySelector('[data-action="toggle-expand"][data-record-id="rec_lost"]').click()`);
    const expandedInfo = await chrome.evaluate(`({
      drawerExists: Boolean(document.querySelector('[data-record-card="rec_lost"] .win-tabs-drawer')),
      tabRows: document.querySelectorAll('[data-record-card="rec_lost"] .tab-row').length,
      groupHeaders: document.querySelectorAll('[data-record-card="rec_lost"] .drawer-group-header').length,
    })`);
    assert.equal(expandedInfo.drawerExists, true);
    assert.equal(expandedInfo.tabRows, 4);
    assert.equal(expandedInfo.groupHeaders, 2);

    // Test inline rename: click start-rename on unnamed window, type name, press Enter
    await chrome.evaluate(`document.querySelector('[data-action="start-rename"][data-record-id="rec_open_unnamed"]').click()`);
    const renameResult = await chrome.evaluate(`(async () => {
      const inp = document.querySelector('input[data-rename-input="rec_open_unnamed"]');
      if (!inp) return { ok: false, reason: 'no input' };
      inp.value = 'Hacker News Reading';
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
      return {
        ok: true,
        newText: document.querySelector('[data-record-card="rec_open_unnamed"] .win-name-btn')?.textContent,
      };
    })()`);
    assert.equal(renameResult.ok, true);
    assert.equal(renameResult.newText, 'Hacker News Reading');

    // Test inline rename focusout NOT swallowing a click on another card's pin button!
    await chrome.evaluate(`document.querySelector('[data-action="start-rename"][data-record-id="rec_open_unnamed"]').click()`);
    const clickDuringEdit = await chrome.evaluate(`(async () => {
      const pinBtn = document.querySelector('[data-action="toggle-pin"][data-record-id="rec_closed_2"]');
      const inp = document.querySelector('input[data-rename-input="rec_open_unnamed"]');
      inp.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: pinBtn }));
      pinBtn.click();
      await new Promise((r) => setTimeout(r, 180));
      return window.__wkMessages.some((m) => m.type === 'TOGGLE_PIN_RECORD' && m.recordId === 'rec_closed_2');
    })()`);
    assert.equal(clickDuringEdit, true, 'Clicking another button while editing a window name must not be swallowed by focusout re-render');

    // Test Search filtering (matches tab group name "Receipts")
    const searchHits = await chrome.evaluate(`(() => {
      const inp = document.getElementById('searchInput');
      inp.value = 'Receipts';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      const count = document.querySelectorAll('.win-card').length;
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return count;
    })()`);
    assert.equal(searchHits, 1, 'Search should match tab group names');

    // Test Select mode -> Bulk Relaunch sends atomic RELAUNCH_RECORDS!
    const bulkResult = await chrome.evaluate(`(async () => {
      document.getElementById('selectModeBtn').click();
      const boxes = Array.from(document.querySelectorAll('input[data-action="toggle-select"]'));
      boxes.forEach((b) => b.click());
      document.getElementById('bulkRelaunchBtn').click();
      await new Promise((r) => setTimeout(r, 150));
      return window.__wkMessages.find((m) => m.type === 'RELAUNCH_RECORDS') || null;
    })()`);
    assert.ok(bulkResult && bulkResult.recordIds.length === 2, `Expected atomic RELAUNCH_RECORDS with 2 IDs, got ${JSON.stringify(bulkResult)}`);

    // Switch to Snapshots tab and save a snapshot
    const snapCount = await chrome.evaluate(`(async () => {
      document.querySelector('.nav-tab[data-view="snapshots"]').click();
      document.getElementById('snapshotLabelInput').value = 'Pre-Deploy';
      document.getElementById('takeSnapshotBtn').click();
      await new Promise((r) => setTimeout(r, 120));
      return document.querySelectorAll('.snap-card').length;
    })()`);
    assert.equal(snapCount, 2);

    // Switch to Settings tab and verify recovery mode toggle & portable install command
    const settingsInfo = await chrome.evaluate(`(async () => {
      document.querySelector('.nav-tab[data-view="settings"]').click();
      const radio = document.querySelector('input[name="recoveryMode"][value="auto_rename"]');
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      return {
        cmd: document.getElementById('settingsInstallCmd').textContent,
        updated: window.__wkMessages.some((m) => m.type === 'UPDATE_SETTINGS' && m.patch?.recoveryMode === 'auto_rename'),
      };
    })()`);
    assert.equal(settingsInfo.updated, true);
    assert.equal(settingsInfo.cmd, './native-host/install.sh', 'Install command should be portable (no hardcoded local username path)');

    // Check Full Dashboard mode (1200x800) with zero overflow
    await chrome.send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await chrome.send('Page.navigate', { url: `${origin}/popup/popup.html?mode=full` });
    await new Promise((r) => setTimeout(r, 350));
    const fullMetrics = await chrome.evaluate(`({
      isFull: document.body.classList.contains('mode-full'),
      popoutHidden: document.getElementById('popoutBtn').classList.contains('hidden'),
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    })`);
    assert.equal(fullMetrics.isFull, true);
    assert.equal(fullMetrics.popoutHidden, true);
    assert.ok(fullMetrics.scrollW <= fullMetrics.clientW);
  } finally {
    await chrome.close();
    server.close();
  }
});
