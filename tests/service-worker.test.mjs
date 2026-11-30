import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * Full end-to-end integration test harness for extension/background/service-worker.js.
 * Simulates Chrome MV3 APIs (windows, tabs, tabGroups, storage.local/session, alarms,
 * action badge, runtime messaging, and Native Messaging) in-process.
 */
function createChromeHarness() {
  let nextWinId = 1000;
  let nextTabId = 5000;
  let nextGroupId = 200;

  const localStore = new Map();
  const sessionStore = new Map();
  const alarms = new Map();
  const badge = { text: '', bg: '', fg: '' };

  const windows = new Map(); // id -> { id, type, incognito, focused, state, left, top, width, height, tabs: [...] }
  const groups = new Map();  // id -> { id, windowId, title, color, collapsed }
  const nativeNames = new Map(); // String(winId) -> string
  const extraProfileNativeWindows = []; // simulated windows from OTHER Chrome profiles!
  let nativeConnected = true;
  let throwOnCreateUrl = null;
  let throwOnCreateBounds = false;
  const nativeCalls = [];

  const listeners = {
    onInstalled: [],
    onStartup: [],
    onAlarm: [],
    onMessage: [],
    winCreated: [],
    winRemoved: [],
    winFocus: [],
    tabCreated: [],
    tabRemoved: [],
    tabUpdated: [],
    tabMoved: [],
    tabAttached: [],
    tabDetached: [],
    tabActivated: [],
    groupCreated: [],
    groupUpdated: [],
    groupRemoved: [],
    groupMoved: [],
  };

  function makeEvent(list) {
    return {
      addListener(fn) { list.push(fn); },
      removeListener(fn) {
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
    };
  }

  function cloneTab(t) {
    return { ...t };
  }

  function cloneWin(w, populate) {
    const out = {
      id: w.id,
      type: w.type || 'normal',
      incognito: Boolean(w.incognito),
      focused: Boolean(w.focused),
      state: w.state || 'normal',
      left: w.left,
      top: w.top,
      width: w.width,
      height: w.height,
    };
    if (populate) {
      out.tabs = w.tabs.map((t, idx) => ({ ...cloneTab(t), index: idx }));
    }
    return out;
  }

  function addWindow({ id, name = '', focused = false, state = 'normal', bounds = { left: 50, top: 60, width: 1200, height: 800 }, tabs = [], tabGroups = [] }) {
    const winId = id ?? nextWinId++;
    const groupKeyToId = new Map();
    for (const g of tabGroups) {
      const gid = nextGroupId++;
      groupKeyToId.set(g.key, gid);
      groups.set(gid, {
        id: gid,
        windowId: winId,
        title: g.title || '',
        color: g.color || 'grey',
        collapsed: Boolean(g.collapsed),
      });
    }
    const tabObjs = tabs.map((t, idx) => ({
      id: nextTabId++,
      windowId: winId,
      index: idx,
      url: t.url ?? '',
      pendingUrl: t.pendingUrl ?? '',
      title: t.title ?? t.url ?? 'New Tab',
      pinned: Boolean(t.pinned),
      active: Boolean(t.active),
      groupId: t.groupKey && groupKeyToId.has(t.groupKey) ? groupKeyToId.get(t.groupKey) : -1,
      favIconUrl: t.favIconUrl ?? '',
    }));
    if (tabObjs.length > 0 && !tabObjs.some((t) => t.active)) {
      tabObjs[0].active = true;
    }
    const win = {
      id: winId,
      type: 'normal',
      incognito: false,
      focused,
      state,
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
      tabs: tabObjs,
    };
    windows.set(winId, win);
    nativeNames.set(String(winId), name);
    return win;
  }

  function getNativeWindowsList() {
    const list = [];
    for (const w of windows.values()) {
      const urls = w.tabs.map((t) => t.url || t.pendingUrl || '');
      const activeIdx = Math.max(0, w.tabs.findIndex((t) => t.active));
      list.push({
        id: String(w.id),
        givenName: nativeNames.get(String(w.id)) || '',
        mode: w.incognito ? 'incognito' : 'normal',
        tabCount: urls.length,
        activeTabIndex: activeIdx,
        activeUrl: urls[activeIdx] || '',
        urls,
      });
    }
    return [...list, ...extraProfileNativeWindows];
  }

  function storageApi(storeMap) {
    return {
      async get(keys) {
        const result = {};
        if (keys == null) {
          for (const [k, v] of storeMap.entries()) result[k] = structuredClone(v);
          return result;
        }
        const arr = Array.isArray(keys) ? keys : [keys];
        for (const k of arr) {
          if (storeMap.has(k)) result[k] = structuredClone(storeMap.get(k));
        }
        return result;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) {
          storeMap.set(k, structuredClone(v));
        }
      },
      async clear() {
        storeMap.clear();
      },
    };
  }

  const chromeMock = {
    runtime: {
      id: 'mplhohaeppgodnbgehkfnfioddbcingd',
      lastError: null,
      onInstalled: makeEvent(listeners.onInstalled),
      onStartup: makeEvent(listeners.onStartup),
      onMessage: makeEvent(listeners.onMessage),
      sendNativeMessage(_hostName, payload, callback) {
        nativeCalls.push(structuredClone(payload));
        if (!nativeConnected) {
          chromeMock.runtime.lastError = { message: 'Specified native messaging host not found.' };
          callback(undefined);
          chromeMock.runtime.lastError = null;
          return;
        }
        if (payload.action === 'ping') {
          callback({ ok: true, chromeRunning: true, hostVersion: '1.0.0' });
        } else if (payload.action === 'listWindows') {
          callback({ ok: true, chromeRunning: true, hostVersion: '1.0.0', windows: getNativeWindowsList() });
        } else if (payload.action === 'setWindowName') {
          const exists = windows.has(Number(payload.windowId));
          if (!exists) {
            callback({ ok: false, error: 'Target Chrome window not found' });
          } else {
            nativeNames.set(String(payload.windowId), String(payload.name ?? ''));
            callback({ ok: true, matchedBy: 'id', windowId: String(payload.windowId), verifiedName: String(payload.name ?? '') });
          }
        } else if (payload.action === 'setMultipleWindowNames') {
          const results = (payload.updates || []).map((u) => {
            if (!windows.has(Number(u.windowId))) {
              return { ok: false, windowId: String(u.windowId), error: 'Target Chrome window not found' };
            }
            nativeNames.set(String(u.windowId), String(u.name ?? ''));
            return { ok: true, matchedBy: 'id', windowId: String(u.windowId), verifiedName: String(u.name ?? '') };
          });
          callback({ ok: true, results });
        } else {
          callback({ ok: false, error: `Unknown action: ${payload.action}` });
        }
      },
    },
    storage: {
      local: storageApi(localStore),
      session: storageApi(sessionStore),
    },
    alarms: {
      async create(name, info) { alarms.set(name, info); },
      onAlarm: makeEvent(listeners.onAlarm),
    },
    action: {
      async setBadgeText({ text }) { badge.text = text; },
      async setBadgeBackgroundColor({ color }) { badge.bg = color; },
      async setBadgeTextColor({ color }) { badge.fg = color; },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onCreated: makeEvent(listeners.winCreated),
      onRemoved: makeEvent(listeners.winRemoved),
      onFocusChanged: makeEvent(listeners.winFocus),
      async getAll({ populate = false, windowTypes } = {}) {
        return Array.from(windows.values())
          .filter((w) => !windowTypes || windowTypes.includes(w.type))
          .map((w) => cloneWin(w, populate));
      },
      async getLastFocused({ windowTypes } = {}) {
        const list = Array.from(windows.values()).filter((w) => !windowTypes || windowTypes.includes(w.type));
        const focused = list.find((w) => w.focused) || list[0] || null;
        return focused ? cloneWin(focused, false) : null;
      },
      async create(opts = {}) {
        if (throwOnCreateBounds && (opts.left !== undefined || opts.width !== undefined)) {
          throw new Error('Invalid bounds for disconnected monitor');
        }
        if (throwOnCreateUrl && opts.url === throwOnCreateUrl) {
          throw new Error('Unsupported URL');
        }
        if (opts.focused) {
          for (const w of windows.values()) w.focused = false;
        }
        const win = addWindow({
          focused: Boolean(opts.focused),
          state: 'normal',
          bounds: {
            left: opts.left ?? 100,
            top: opts.top ?? 100,
            width: opts.width ?? 1100,
            height: opts.height ?? 750,
          },
          tabs: [{ url: opts.url || 'chrome://newtab/', title: opts.url || 'New Tab', active: true }],
        });
        return cloneWin(win, true);
      },
      async update(windowId, updateInfo = {}) {
        const w = windows.get(windowId);
        if (!w) throw new Error(`No window ${windowId}`);
        if (updateInfo.focused) {
          for (const other of windows.values()) other.focused = false;
          w.focused = true;
        }
        if (updateInfo.state) w.state = updateInfo.state;
        return cloneWin(w, false);
      },
    },
    tabs: {
      onCreated: makeEvent(listeners.tabCreated),
      onRemoved: makeEvent(listeners.tabRemoved),
      onUpdated: makeEvent(listeners.tabUpdated),
      onMoved: makeEvent(listeners.tabMoved),
      onAttached: makeEvent(listeners.tabAttached),
      onDetached: makeEvent(listeners.tabDetached),
      onActivated: makeEvent(listeners.tabActivated),
      async query(queryInfo = {}) {
        const out = [];
        for (const w of windows.values()) {
          if (queryInfo.windowId != null && w.id !== queryInfo.windowId) continue;
          w.tabs.forEach((t, idx) => out.push({ ...cloneTab(t), index: idx }));
        }
        return out;
      },
      async create(opts = {}) {
        if (throwOnCreateUrl && opts.url === throwOnCreateUrl) {
          throw new Error('Cannot open restricted URL');
        }
        const w = opts.windowId != null ? windows.get(opts.windowId) : Array.from(windows.values())[0];
        if (!w) throw new Error('Target window missing');
        const tab = {
          id: nextTabId++,
          windowId: w.id,
          index: typeof opts.index === 'number' ? opts.index : w.tabs.length,
          url: opts.url || 'chrome://newtab/',
          pendingUrl: '',
          title: opts.url || 'New Tab',
          pinned: Boolean(opts.pinned),
          active: Boolean(opts.active),
          groupId: -1,
          favIconUrl: '',
        };
        if (tab.active) w.tabs.forEach((t) => { t.active = false; });
        w.tabs.splice(tab.index, 0, tab);
        w.tabs.forEach((t, idx) => { t.index = idx; });
        return cloneTab(tab);
      },
      async update(tabId, props = {}) {
        for (const w of windows.values()) {
          const t = w.tabs.find((x) => x.id === tabId);
          if (t) {
            if (props.pinned !== undefined) t.pinned = Boolean(props.pinned);
            if (props.active) {
              w.tabs.forEach((x) => { x.active = false; });
              t.active = true;
              // Simulate real Chrome behavior: activating a tab in a collapsed group expands that group!
              if (t.groupId >= 0 && groups.has(t.groupId)) {
                groups.get(t.groupId).collapsed = false;
              }
            }
            return cloneTab(t);
          }
        }
        throw new Error(`No tab ${tabId}`);
      },
      async group({ tabIds, createProperties }) {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        const winId = createProperties?.windowId;
        const gid = nextGroupId++;
        groups.set(gid, { id: gid, windowId: winId, title: '', color: 'grey', collapsed: false });
        for (const w of windows.values()) {
          for (const t of w.tabs) {
            if (ids.includes(t.id)) t.groupId = gid;
          }
        }
        return gid;
      },
    },
    tabGroups: {
      onCreated: makeEvent(listeners.groupCreated),
      onUpdated: makeEvent(listeners.groupUpdated),
      onRemoved: makeEvent(listeners.groupRemoved),
      onMoved: makeEvent(listeners.groupMoved),
      async query() {
        return Array.from(groups.values()).map((g) => ({ ...g }));
      },
      async update(groupId, props = {}) {
        const g = groups.get(groupId);
        if (!g) throw new Error(`No group ${groupId}`);
        if (props.title !== undefined) g.title = props.title;
        if (props.color !== undefined) g.color = props.color;
        if (props.collapsed !== undefined) g.collapsed = Boolean(props.collapsed);
        return { ...g };
      },
    },
  };

  function sendMessage(msg) {
    return new Promise((resolve) => {
      for (const fn of listeners.onMessage) {
        fn(msg, {}, resolve);
      }
    });
  }

  return {
    chromeMock,
    windows,
    groups,
    nativeNames,
    extraProfileNativeWindows,
    localStore,
    sessionStore,
    alarms,
    badge,
    nativeCalls,
    listeners,
    addWindow,
    sendMessage,
    setNativeConnected(val) { nativeConnected = val; },
    setThrowOnCreateUrl(url) { throwOnCreateUrl = url; },
    setThrowOnCreateBounds(val) { throwOnCreateBounds = val; },
  };
}

let swLoadCounter = 0;
async function bootServiceWorker(harness) {
  globalThis.chrome = harness.chromeMock;
  swLoadCounter += 1;
  // Cache-busting query string loads a fresh isolated service-worker module per test!
  await import(`../extension/background/service-worker.js?test=${swLoadCounter}`);
}

test('E2E: full lifecycle — multi-profile isolation, rename, crash recovery, tab-group collapse preservation, and relaunch', async () => {
  const h = createChromeHarness();
  await bootServiceWorker(h);

  // Add another Chrome profile's window to native host output — must NEVER appear in our profile's inventory!
  h.extraProfileNativeWindows.push({
    id: '99999',
    givenName: 'Other Profile Secret',
    mode: 'normal',
    tabCount: 1,
    activeTabIndex: 0,
    activeUrl: 'https://corp.internal/',
    urls: ['https://corp.internal/'],
  });

  // Open 2 windows in this profile (one with pinned tab + 2 Tab Groups, one collapsed!)
  const w1 = h.addWindow({
    name: 'Engineering',
    focused: true,
    tabs: [
      { url: 'https://mail.google.com/', title: 'Gmail', pinned: true },
      { url: 'https://github.com/org/app', title: 'Repo', groupKey: 'grpA', active: true, favIconUrl: 'data:image/png;base64,' + 'A'.repeat(50000) },
      { url: 'https://linear.app/issues', title: 'Linear', groupKey: 'grpA' },
      { url: 'https://docs.rs/tokio', title: 'Tokio', groupKey: 'grpB' },
      { url: 'https://developer.chrome.com/', title: 'Chrome Docs', groupKey: 'grpB' },
    ],
    tabGroups: [
      { key: 'grpA', title: 'Active Sprint', color: 'blue', collapsed: false },
      { key: 'grpB', title: 'Reference', color: 'green', collapsed: true },
    ],
  });
  const w2 = h.addWindow({
    name: 'Finance',
    tabs: [
      { url: 'https://bank.example.com/', title: 'Bank', active: true },
      { url: 'https://sheets.google.com/budget', title: 'Budget' },
    ],
  });

  // Initial sync
  const st1 = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  assert.equal(st1.ok, true);
  assert.equal(st1.records.length, 2, 'Should track only this profile windows, ignoring other profile');
  assert.ok(!st1.records.some((r) => r.name === 'Other Profile Secret'));

  // Verify no bloated data: favIconUrl stored!
  const engRec = st1.records.find((r) => r.name === 'Engineering');
  assert.ok(engRec);
  assert.equal(engRec.tabGroups.length, 2);
  const rawStoredJson = JSON.stringify(st1.records);
  assert.ok(!rawStoredJson.includes('AAAA'.repeat(100)), 'Should not store bloated base64 favIconUrl blobs');

  // Rename Finance -> Taxes 2026 via extension UI
  const finRec = st1.records.find((r) => r.name === 'Finance');
  const ren = await h.sendMessage({ type: 'RENAME_RECORD', recordId: finRec.id, name: 'Taxes 2026' });
  assert.equal(ren.ok, true);
  assert.equal(ren.nativeSynced, true);
  assert.equal(h.nativeNames.get(String(w2.id)), 'Taxes 2026');

  // Simulate CRASH & RESTART:
  // - Chrome session storage is wiped
  // - Old windows are gone
  // - Chrome partially restores Engineering under a NEW window ID with EMPTY givenName!
  // - Taxes 2026 is completely missing!
  await h.sessionStore.clear();
  h.windows.clear();
  h.groups.clear();
  h.nativeNames.clear();

  const w1Reborn = h.addWindow({
    name: '', // Chrome lost the native name!
    focused: true,
    tabs: [
      { url: 'https://mail.google.com/', title: 'Gmail', pinned: true },
      { url: 'https://github.com/org/app', title: 'Repo', active: true },
      { url: 'https://linear.app/issues', title: 'Linear' },
      { url: 'https://docs.rs/tokio', title: 'Tokio' },
      { url: 'https://developer.chrome.com/', title: 'Chrome Docs' },
    ],
  });

  // Fire startup sync
  const stCrash = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  assert.equal(stCrash.ok, true);

  // Pre-restart snapshot must have been created automatically!
  assert.ok(stCrash.snapshots.some((s) => s.kind === 'auto_restart'), 'Pre-restart snapshot created');

  const engAfter = stCrash.records.find((r) => r.id === engRec.id);
  const taxAfter = stCrash.records.find((r) => r.id === finRec.id);
  assert.equal(engAfter.status, 'name_lost', 'Engineering should be detected as name_lost');
  assert.equal(engAfter.liveWindowId, w1Reborn.id);
  assert.equal(taxAfter.status, 'missing', 'Taxes 2026 should be detected as missing');
  assert.equal(h.badge.text, '2', 'Toolbar badge should show 2 items needing recovery');

  // Banner mode is default — native name should NOT be applied silently yet
  assert.equal(h.nativeNames.get(String(w1Reborn.id)), '');

  // User clicks "Re-apply Lost Names"
  const reapply = await h.sendMessage({ type: 'REAPPLY_ALL_LOST_NAMES' });
  assert.equal(reapply.ok, true);
  assert.equal(reapply.restoredCount, 1);
  assert.equal(h.nativeNames.get(String(w1Reborn.id)), 'Engineering');
  assert.equal(h.badge.text, '1', 'Badge drops to 1 (Taxes 2026 still missing)');

  // User clicks "Relaunch Missing Named" (with bounds failure fallback simulated too!)
  h.setThrowOnCreateBounds(true);
  const relaunchAll = await h.sendMessage({ type: 'RELAUNCH_ALL_MISSING', onlyNamed: true });
  h.setThrowOnCreateBounds(false);
  assert.equal(relaunchAll.ok, true);
  assert.equal(relaunchAll.launchedCount, 1);
  assert.equal(h.badge.text, '', 'Badge clears once everything recovered');

  const relaunchedWinId = relaunchAll.launched[0].windowId;
  assert.equal(h.nativeNames.get(String(relaunchedWinId)), 'Taxes 2026', 'Relaunched window gets real native Chrome name');

  // Now close Engineering and relaunch it — verify collapsed Tab Group stays collapsed & pinned tab stays pinned!
  h.windows.delete(w1Reborn.id);
  h.nativeNames.delete(String(w1Reborn.id));
  await h.sendMessage({ type: 'SYNC_NOW' });

  // Restore original groups onto Engineering record via snapshot restore!
  const preSnap = stCrash.snapshots.find((s) => s.kind === 'auto_restart');
  const engSnapWin = preSnap.windows.find((w) => w.name === 'Engineering');
  const snapRes = await h.sendMessage({
    type: 'RESTORE_SNAPSHOT_WINDOW',
    snapshotId: preSnap.id,
    windowId: engSnapWin.id,
  });
  assert.equal(snapRes.ok, true);

  const restoredWin = h.windows.get(snapRes.windowId);
  assert.equal(restoredWin.tabs[0].pinned, true, 'Pinned tab preserved');
  assert.equal(restoredWin.tabs[1].active, true, 'Active tab preserved');

  const restoredGroups = Array.from(h.groups.values()).filter((g) => g.windowId === snapRes.windowId);
  assert.equal(restoredGroups.length, 2, 'Both tab groups restored');
  const refGroup = restoredGroups.find((g) => g.title === 'Reference');
  const sprintGroup = restoredGroups.find((g) => g.title === 'Active Sprint');
  assert.equal(refGroup.color, 'green');
  assert.equal(refGroup.collapsed, true, 'Collapsed Tab Group MUST remain collapsed after activeTab restore!');
  assert.equal(sprintGroup.color, 'blue');
  assert.equal(sprintGroup.collapsed, false);

  // Verify snapshot restore re-linked the existing closed record instead of creating a duplicate!
  const finalState = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  const engMatches = finalState.records.filter((r) => r.name === 'Engineering');
  assert.equal(engMatches.length, 1, 'Snapshot restore should re-link closed record without duplicating');
});

test('E2E: async Cmd+Shift+T blank-tab race condition re-links saved named window cleanly', async () => {
  const h = createChromeHarness();
  await bootServiceWorker(h);

  const w = h.addWindow({
    name: 'Deep Work',
    focused: true,
    tabs: [
      { url: 'https://arxiv.org/abs/2601.12345', title: 'Paper' },
      { url: 'https://notion.so/notes', title: 'Notes' },
      { url: 'https://github.com/me/proj', title: 'Proj' },
    ],
  });

  const st1 = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  const savedId = st1.records[0].id;

  // Close window
  h.windows.delete(w.id);
  h.nativeNames.delete(String(w.id));
  await h.sendMessage({ type: 'SYNC_NOW' });

  // User presses Cmd+Shift+T: at t=0ms Chrome creates window with blank/loading tab first!
  const reborn = h.addWindow({
    name: '',
    tabs: [{ url: 'chrome://newtab/', title: 'New Tab' }],
  });
  await h.sendMessage({ type: 'SYNC_NOW' });

  // At t=300ms Chrome finishes loading the restored tabs into that same window!
  reborn.tabs = [
    { id: 9001, windowId: reborn.id, index: 0, url: 'https://arxiv.org/abs/2601.12345', title: 'Paper', pinned: false, active: true, groupId: -1 },
    { id: 9002, windowId: reborn.id, index: 1, url: 'https://notion.so/notes', title: 'Notes', pinned: false, active: false, groupId: -1 },
    { id: 9003, windowId: reborn.id, index: 2, url: 'https://github.com/me/proj', title: 'Proj', pinned: false, active: false, groupId: -1 },
  ];

  const stAfterLoad = await h.sendMessage({ type: 'SYNC_NOW' });
  const deepWork = stAfterLoad.records.find((r) => r.id === savedId);
  assert.equal(deepWork.status, 'name_lost', 'Late-loaded Cmd+Shift+T window must re-link to Deep Work and flag name_lost!');
  assert.equal(deepWork.liveWindowId, reborn.id);
  assert.equal(stAfterLoad.records.length, 1, 'Transient blank placeholder record must be discarded');
});

test('E2E: atomic bulk RELAUNCH_RECORDS, DELETE_RECORDS, and restricted URL fallback', async () => {
  const h = createChromeHarness();
  await bootServiceWorker(h);

  const wA = h.addWindow({
    name: 'Alpha',
    tabs: [
      { url: 'chrome://restricted-bad-url', title: 'Bad' },
      { url: 'https://alpha.example.com/', title: 'Alpha Home' },
    ],
  });
  const wB = h.addWindow({
    name: 'Beta',
    tabs: [{ url: 'https://beta.example.com/', title: 'Beta Home' }],
  });

  const st1 = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  const idA = st1.records.find((r) => r.name === 'Alpha').id;
  const idB = st1.records.find((r) => r.name === 'Beta').id;

  // Close both windows
  h.windows.clear();
  h.nativeNames.clear();
  await h.sendMessage({ type: 'SYNC_NOW' });

  // Simulate Chrome rejecting the first URL on window creation
  h.setThrowOnCreateUrl('chrome://restricted-bad-url');
  const bulk = await h.sendMessage({ type: 'RELAUNCH_RECORDS', recordIds: [idA, idB] });
  h.setThrowOnCreateUrl(null);

  assert.equal(bulk.ok, true);
  assert.equal(bulk.launchedCount, 2, 'Both windows relaunched atomically in background');
  assert.equal(h.windows.size, 2);

  // Close both and test atomic DELETE_RECORDS
  h.windows.clear();
  h.nativeNames.clear();
  await h.sendMessage({ type: 'SYNC_NOW' });
  const del = await h.sendMessage({ type: 'DELETE_RECORDS', recordIds: [idA, idB] });
  assert.equal(del.ok, true);
  assert.equal(del.deletedCount, 2);

  const stEmpty = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  assert.equal(stEmpty.records.length, 0);
});

test('E2E: named_only scope keeps open unnamed windows visible to name, drops them once closed', async () => {
  const h = createChromeHarness();
  await bootServiceWorker(h);

  await h.sendMessage({ type: 'UPDATE_SETTINGS', patch: { trackingScope: 'named_only' } });
  const w = h.addWindow({
    name: '',
    tabs: [{ url: 'https://news.ycombinator.com/', title: 'HN' }],
  });

  const stOpen = await h.sendMessage({ type: 'GET_STATE', refresh: true });
  assert.equal(stOpen.records.length, 1, 'Open unnamed window should remain visible so user can click to name it');

  h.windows.delete(w.id);
  h.nativeNames.delete(String(w.id));
  const stClosed = await h.sendMessage({ type: 'SYNC_NOW' });
  assert.equal(stClosed.records.length, 0, 'In named_only mode, unnamed unpinned windows drop upon closing');
});
