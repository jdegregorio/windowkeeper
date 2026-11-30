import {
  ALARM_NAMES,
  DEFAULT_SETTINGS,
  EXTENSION_ID,
  RECOVERY_MODES,
} from '../shared/constants.js';
import {
  computeWorkspaceFingerprint,
  generateRecordId,
  isMeaningfulWindow,
  matchNativeWindow,
  reconcileInventory,
  serializeLiveWindow,
} from '../shared/matcher.js';
import {
  detectBrowserRestart,
  loadAllState,
  saveStatePatch,
  validateImportBundle,
} from '../shared/storage.js';
import {
  listNativeWindows,
  pingNativeHost,
  setMultipleNativeWindowNames,
  setNativeWindowName,
} from './native-bridge.js';

let syncChain = Promise.resolve();
let debounceTimer = null;
let pendingForceNative = false;
let lastNativeFetchAt = 0;
let cachedNativeWindows = null;
const NATIVE_CACHE_MS = 2500;

function enqueue(task) {
  syncChain = syncChain.then(task, task);
  return syncChain;
}

function scheduleDebouncedSync(delayMs = 450, forceNative = false) {
  pendingForceNative = pendingForceNative || forceNative;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const shouldForce = pendingForceNative;
    pendingForceNative = false;
    debounceTimer = null;
    enqueue(() => runSync({ forceNative: shouldForce })).catch((err) => {
      console.error('[WindowKeeper] debounced sync failed:', err);
    });
  }, delayMs);
}

async function ensureAlarms(settings) {
  const snapshotPeriod = Math.max(5, Number(settings?.snapshotIntervalMinutes) || 15);
  await chrome.alarms.create(ALARM_NAMES.SYNC_HEARTBEAT, { periodInMinutes: 1 });
  await chrome.alarms.create(ALARM_NAMES.AUTO_SNAPSHOT, { periodInMinutes: snapshotPeriod });
  await chrome.alarms.create(ALARM_NAMES.PRUNE_OLD, { periodInMinutes: 360 });
}

async function getCurrentProfileLiveWindows() {
  const [windows, groups] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
    chrome.tabGroups.query({}).catch(() => []),
  ]);

  const groupsById = new Map();
  for (const g of groups) {
    groupsById.set(g.id, g);
  }

  return windows
    .filter((w) => !w.incognito && w.type === 'normal')
    .map((w) => ({
      raw: w,
      serialized: serializeLiveWindow(w, groupsById),
    }));
}

async function fetchNativeWindows({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedNativeWindows && now - lastNativeFetchAt < NATIVE_CACHE_MS) {
    return { ok: true, windows: cachedNativeWindows, cached: true };
  }

  const resp = await listNativeWindows();
  if (resp.ok && Array.isArray(resp.windows)) {
    cachedNativeWindows = resp.windows;
    lastNativeFetchAt = now;
  } else {
    cachedNativeWindows = null;
  }
  return resp;
}

function buildNativeMap(liveEntries, nativeWindows) {
  if (!Array.isArray(nativeWindows)) return null;
  const map = new Map();
  for (const entry of liveEntries) {
    const matched = matchNativeWindow(entry.raw, nativeWindows);
    if (matched) {
      map.set(entry.raw.id, matched);
    }
  }
  return map;
}

async function updateToolbarBadge(records) {
  const nameLostCount = records.filter((r) => r.status === 'name_lost' && !r.recoveryDismissed).length;
  const missingCount = records.filter(
    (r) => r.status === 'missing' && !r.recoveryDismissed && ((r.name || '').trim() || r.pinned)
  ).length;
  const totalAttention = nameLostCount + missingCount;

  if (totalAttention > 0) {
    await chrome.action.setBadgeText({ text: String(totalAttention) });
    await chrome.action.setBadgeBackgroundColor({
      color: missingCount > 0 ? '#d97706' : '#2563eb',
    });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: '#ffffff' }).catch(() => {});
    }
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

async function runSync({ forceNative = false, explicitRestart = false } = {}) {
  const now = Date.now();
  const state = await loadAllState();
  const sessionRestarted = await detectBrowserRestart();
  const browserRestarted = explicitRestart || sessionRestarted;

  // Before running a restart reconciliation, snapshot the pre-restart state so it's safely preserved in history!
  if (browserRestarted && state.records.some((r) => r.status === 'open' || r.status === 'name_lost')) {
    const preRestartSnap = createSnapshotObject(
      state.records,
      'Before Restart',
      'auto_restart',
      state.meta.lastHeartbeatAt || now
    );
    if (preRestartSnap.windows.length > 0) {
      state.snapshots = [preRestartSnap, ...state.snapshots].slice(0, state.settings.maxSnapshots || 30);
    }
  }

  const liveEntries = await getCurrentProfileLiveWindows();
  const liveSerialized = liveEntries.map((e) => e.serialized);

  const nativeResp = await fetchNativeWindows({ force: forceNative || browserRestarted });
  let nativeMap = null;

  const nextBridge = {
    ...state.meta.bridge,
    lastCheckedAt: now,
  };

  if (nativeResp.ok) {
    nativeMap = buildNativeMap(liveEntries, nativeResp.windows);
    nextBridge.connected = true;
    nextBridge.chromeRunning = nativeResp.chromeRunning !== false;
    nextBridge.hostVersion = nativeResp.hostVersion || nextBridge.hostVersion || '1.0.0';
    nextBridge.lastError = null;
  } else {
    nextBridge.connected = false;
    nextBridge.lastError = nativeResp.error || 'Native host unavailable';
  }

  const { records, autoRenameQueue } = reconcileInventory({
    liveWindows: liveSerialized,
    existingRecords: state.records,
    nativeMap,
    browserRestarted,
    lastHeartbeatAt: state.meta.lastHeartbeatAt || 0,
    settings: state.settings,
    now,
  });

  // Execute silent auto-renames when recoveryMode === 'auto_rename'
  if (autoRenameQueue.length > 0 && nextBridge.connected) {
    const batchResp = await setMultipleNativeWindowNames(autoRenameQueue);
    if (batchResp.ok && Array.isArray(batchResp.results)) {
      cachedNativeWindows = null;
      const byRecordId = new Map(autoRenameQueue.map((q, idx) => [q.recordId, batchResp.results[idx]]));
      for (const rec of records) {
        const res = byRecordId.get(rec.id);
        if (res && res.ok) {
          rec.status = 'open';
          rec.nameLost = false;
          rec.lastSyncedNativeName = rec.name;
          rec.recoveryDismissed = false;
        }
      }
    }
  }

  const nextMeta = {
    ...state.meta,
    lastSyncAt: now,
    lastHeartbeatAt: now,
    bridge: nextBridge,
  };

  await saveStatePatch({
    records,
    snapshots: state.snapshots,
    meta: nextMeta,
  });

  await updateToolbarBadge(records);

  return {
    records,
    snapshots: state.snapshots,
    settings: state.settings,
    meta: nextMeta,
  };
}

function createSnapshotObject(records, label, kind = 'manual', createdAt = Date.now()) {
  const openWindows = (records || [])
    .filter((r) => r.status === 'open' || r.status === 'name_lost')
    .filter((r) => (r.name || '').trim() || isMeaningfulWindow(r.tabs))
    .map((r) => ({
      id: r.id,
      name: r.name || '',
      pinned: Boolean(r.pinned),
      state: r.state || 'normal',
      bounds: r.bounds ? { ...r.bounds } : undefined,
      activeTabIndex: r.activeTabIndex || 0,
      tabs: (r.tabs || []).map((t) => ({ ...t })),
      tabGroups: (r.tabGroups || []).map((g) => ({ ...g })),
    }));

  const totalTabs = openWindows.reduce((sum, w) => sum + w.tabs.length, 0);
  const namedCount = openWindows.filter((w) => (w.name || '').trim()).length;

  return {
    id: `snap_${createdAt.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    label: label || (kind === 'manual' ? 'Manual Snapshot' : 'Auto Snapshot'),
    kind,
    createdAt,
    windowCount: openWindows.length,
    namedCount,
    totalTabs,
    windows: openWindows,
  };
}

async function takeSnapshot({ label = '', kind = 'manual', onlyIfChanged = false } = {}) {
  const state = await runSync({ forceNative: kind === 'manual' });
  const fp = computeWorkspaceFingerprint(state.records);
  if (onlyIfChanged && fp === state.meta.lastSnapshotFingerprint) {
    return { created: false, snapshots: state.snapshots };
  }

  const snap = createSnapshotObject(state.records, label, kind, Date.now());
  if (snap.windows.length === 0) {
    return { created: false, snapshots: state.snapshots };
  }

  const maxSnaps = Math.max(5, Number(state.settings.maxSnapshots) || 30);
  const nextSnapshots = [snap, ...state.snapshots].slice(0, maxSnaps);
  const nextMeta = {
    ...state.meta,
    lastSnapshotFingerprint: fp,
  };

  await saveStatePatch({ snapshots: nextSnapshots, meta: nextMeta });
  return { created: true, snapshot: snap, snapshots: nextSnapshots };
}

function sanitizeUrlForRestore(url) {
  if (!url || typeof url !== 'string') return 'chrome://newtab/';
  const trimmed = url.trim();
  if (!trimmed) return 'chrome://newtab/';
  if (/^chrome:\/\/(crash|kill|hang|shorthang|gpuclean|gpucrash|inducebrowsercrashforrealz)/i.test(trimmed)) {
    return 'chrome://newtab/';
  }
  return trimmed;
}

async function createTabSafe(windowId, tabSpec, index) {
  const url = sanitizeUrlForRestore(tabSpec.url);
  try {
    return await chrome.tabs.create({
      windowId,
      url,
      pinned: Boolean(tabSpec.pinned),
      active: false,
      index,
    });
  } catch {
    return await chrome.tabs.create({
      windowId,
      url: 'chrome://newtab/',
      pinned: Boolean(tabSpec.pinned),
      active: false,
      index,
    });
  }
}

async function createWindowSafe(firstUrl, bounds, restoreBounds, focused) {
  const safeUrl = sanitizeUrlForRestore(firstUrl);
  const baseOpts = { url: safeUrl, focused: Boolean(focused), type: 'normal' };

  if (restoreBounds && bounds) {
    const withBounds = { ...baseOpts };
    if (typeof bounds.left === 'number') withBounds.left = Math.round(bounds.left);
    if (typeof bounds.top === 'number') withBounds.top = Math.round(bounds.top);
    if (typeof bounds.width === 'number' && bounds.width >= 300) {
      withBounds.width = Math.round(bounds.width);
    }
    if (typeof bounds.height === 'number' && bounds.height >= 240) {
      withBounds.height = Math.round(bounds.height);
    }
    try {
      return await chrome.windows.create(withBounds);
    } catch {
      // Retry without bounds (e.g. disconnected external monitor)
    }
  }

  try {
    return await chrome.windows.create(baseOpts);
  } catch {
    // Final fallback if Chrome rejects the first tab's URL (e.g. restricted scheme)
    return await chrome.windows.create({
      url: 'chrome://newtab/',
      focused: Boolean(focused),
      type: 'normal',
    });
  }
}

async function relaunchWindowSpec(
  spec,
  { existingRecordId = null, restoreBounds = true, focused = true } = {}
) {
  const tabs = Array.isArray(spec.tabs) && spec.tabs.length > 0
    ? spec.tabs
    : [{ url: 'chrome://newtab/', title: 'New Tab', pinned: false, active: true, groupKey: null }];

  const newWin = await createWindowSafe(tabs[0].url, spec.bounds, restoreBounds, focused);

  const createdTabs = [];
  const firstTab = newWin.tabs && newWin.tabs[0];
  if (firstTab) {
    if (tabs[0].pinned) {
      await chrome.tabs.update(firstTab.id, { pinned: true }).catch(() => {});
    }
    createdTabs.push({ tab: firstTab, spec: tabs[0] });
  }

  for (let i = 1; i < tabs.length; i++) {
    const t = await createTabSafe(newWin.id, tabs[i], i);
    createdTabs.push({ tab: t, spec: tabs[i] });
  }

  // Restore active tab BEFORE collapsing tab groups so activating a tab doesn't expand collapsed groups
  const desiredActiveIdx =
    typeof spec.activeTabIndex === 'number' && spec.activeTabIndex >= 0 && spec.activeTabIndex < createdTabs.length
      ? spec.activeTabIndex
      : Math.max(0, createdTabs.findIndex((item) => item.spec.active));
  const activeTabId = createdTabs[desiredActiveIdx]?.tab?.id ?? null;
  if (activeTabId != null) {
    await chrome.tabs.update(activeTabId, { active: true }).catch(() => {});
  }

  // Restore Tab Groups with exact titles, colors, and collapsed states
  const groupSpecByKey = new Map((spec.tabGroups || []).map((g) => [g.key, g]));
  const tabsByGroupKey = new Map();
  for (const item of createdTabs) {
    if (!item.spec.pinned && item.spec.groupKey) {
      if (!tabsByGroupKey.has(item.spec.groupKey)) {
        tabsByGroupKey.set(item.spec.groupKey, []);
      }
      tabsByGroupKey.get(item.spec.groupKey).push(item.tab.id);
    }
  }

  for (const [groupKey, tabIds] of tabsByGroupKey.entries()) {
    if (tabIds.length === 0) continue;
    try {
      const groupId = await chrome.tabs.group({
        tabIds,
        createProperties: { windowId: newWin.id },
      });
      const gSpec = groupSpecByKey.get(groupKey);
      if (gSpec) {
        const containsActive = activeTabId != null && tabIds.includes(activeTabId);
        await chrome.tabGroups.update(groupId, {
          title: gSpec.title || '',
          color: gSpec.color || 'grey',
          collapsed: Boolean(gSpec.collapsed) && !containsActive,
        });
      }
    } catch (err) {
      console.warn('[WindowKeeper] Failed to restore tab group:', err);
    }
  }

  // Apply Chrome's real native Window -> Name Window... via macOS helper BEFORE changing window state
  let nativeSynced = false;
  const desiredName = (spec.name || '').trim();
  if (desiredName) {
    const resp = await setNativeWindowName({
      windowId: newWin.id,
      name: desiredName,
      fallbackUrls: tabs.map((t) => sanitizeUrlForRestore(t.url)),
      fallbackActiveUrl: sanitizeUrlForRestore(tabs[desiredActiveIdx]?.url || tabs[0].url),
      fallbackTabCount: tabs.length,
    });
    nativeSynced = Boolean(resp.ok);
    cachedNativeWindows = null;
  }

  // Restore minimized/maximized state if appropriate
  if (restoreBounds && spec.state && spec.state !== 'normal') {
    await chrome.windows.update(newWin.id, { state: spec.state }).catch(() => {});
  }

  // Immediately link the inventory record to the new liveWindowId to avoid duplicates
  const state = await loadAllState();
  const now = Date.now();
  let linkedRecord = existingRecordId
    ? state.records.find((r) => r.id === existingRecordId)
    : null;

  if (linkedRecord) {
    linkedRecord.liveWindowId = newWin.id;
    linkedRecord.status = desiredName && !nativeSynced ? 'name_lost' : 'open';
    linkedRecord.nameLost = Boolean(desiredName && !nativeSynced);
    linkedRecord.lastSyncedNativeName = nativeSynced ? desiredName : '';
    linkedRecord.closedAt = null;
    linkedRecord.missingSince = null;
    linkedRecord.recoveryDismissed = false;
    linkedRecord.lastSeenAt = now;
  } else {
    linkedRecord = {
      id: generateRecordId(),
      name: desiredName,
      lastSyncedNativeName: nativeSynced ? desiredName : '',
      status: desiredName && !nativeSynced ? 'name_lost' : 'open',
      nameLost: Boolean(desiredName && !nativeSynced),
      pinned: Boolean(spec.pinned),
      recoveryDismissed: false,
      liveWindowId: newWin.id,
      focused: Boolean(focused),
      state: spec.state || 'normal',
      bounds: spec.bounds,
      activeTabIndex: desiredActiveIdx,
      tabs,
      tabGroups: spec.tabGroups || [],
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      closedAt: null,
      missingSince: null,
    };
    state.records.unshift(linkedRecord);
  }

  await saveStatePatch({ records: state.records });
  await updateToolbarBadge(state.records);

  return { windowId: newWin.id, recordId: linkedRecord.id, nativeSynced };
}

function findReusableClosedRecordId(records, winSpecId) {
  if (!winSpecId) return null;
  const match = records.find(
    (r) => r.id === winSpecId && r.status !== 'open' && r.status !== 'name_lost'
  );
  return match ? match.id : null;
}

async function pruneOldClosedUnnamed() {
  const state = await loadAllState();
  const days = Number(state.settings.autoPruneUnnamedDays);
  if (!days || days <= 0) return;

  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const filtered = state.records.filter((r) => {
    if (r.status === 'open' || r.status === 'name_lost' || r.status === 'missing') return true;
    if (r.pinned || (r.name || '').trim()) return true;
    const refTime = r.closedAt || r.lastSeenAt || r.updatedAt || 0;
    return refTime >= cutoff;
  });

  if (filtered.length !== state.records.length) {
    await saveStatePatch({ records: filtered });
  }
}

// ============================================================================
// Chrome Lifecycle & Event Listeners
// ============================================================================

chrome.runtime.onInstalled.addListener(() => {
  enqueue(async () => {
    const state = await loadAllState();
    await ensureAlarms(state.settings);
    await runSync({ forceNative: true });
  });
});

chrome.runtime.onStartup.addListener(() => {
  enqueue(async () => {
    const state = await loadAllState();
    await ensureAlarms(state.settings);
    await runSync({ forceNative: true, explicitRestart: true });
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAMES.SYNC_HEARTBEAT) {
    enqueue(() => runSync({ forceNative: true })).catch(() => {});
  } else if (alarm.name === ALARM_NAMES.AUTO_SNAPSHOT) {
    enqueue(() => takeSnapshot({ label: 'Auto Snapshot', kind: 'auto', onlyIfChanged: true })).catch(() => {});
  } else if (alarm.name === ALARM_NAMES.PRUNE_OLD) {
    enqueue(() => pruneOldClosedUnnamed()).catch(() => {});
  }
});

// Window & Tab mutations trigger clean debounced syncs
chrome.windows.onCreated.addListener(() => scheduleDebouncedSync(500, true));
chrome.windows.onRemoved.addListener(() => scheduleDebouncedSync(200, false));
chrome.windows.onFocusChanged.addListener((winId) => {
  if (winId !== chrome.windows.WINDOW_ID_NONE) {
    scheduleDebouncedSync(350, true);
  }
});
chrome.tabs.onCreated.addListener(() => scheduleDebouncedSync(450, false));
chrome.tabs.onRemoved.addListener(() => scheduleDebouncedSync(350, false));
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.title || changeInfo.pinned !== undefined || changeInfo.status === 'complete') {
    scheduleDebouncedSync(550, false);
  }
});
chrome.tabs.onMoved.addListener(() => scheduleDebouncedSync(450, false));
chrome.tabs.onAttached.addListener(() => scheduleDebouncedSync(350, false));
chrome.tabs.onDetached.addListener(() => scheduleDebouncedSync(350, false));
chrome.tabs.onActivated.addListener(() => scheduleDebouncedSync(500, false));
chrome.tabGroups.onCreated.addListener(() => scheduleDebouncedSync(400, false));
chrome.tabGroups.onUpdated.addListener(() => scheduleDebouncedSync(400, false));
chrome.tabGroups.onRemoved.addListener(() => scheduleDebouncedSync(400, false));
chrome.tabGroups.onMoved.addListener(() => scheduleDebouncedSync(400, false));

// ============================================================================
// UI Message Handler
// ============================================================================

async function handleMessage(msg) {
  switch (msg?.type) {
    case 'GET_STATE': {
      const state = await enqueue(() => runSync({ forceNative: Boolean(msg.refresh) }));
      const currentWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      return {
        ok: true,
        ...state,
        currentWindowId: currentWin?.id ?? null,
        extensionId: chrome.runtime.id || EXTENSION_ID,
      };
    }

    case 'SYNC_NOW': {
      cachedNativeWindows = null;
      const state = await enqueue(() => runSync({ forceNative: true }));
      const currentWin = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      return {
        ok: true,
        ...state,
        currentWindowId: currentWin?.id ?? null,
        extensionId: chrome.runtime.id || EXTENSION_ID,
      };
    }

    case 'RENAME_RECORD': {
      return enqueue(async () => {
        const state = await loadAllState();
        const rec = state.records.find((r) => r.id === msg.recordId);
        if (!rec) return { ok: false, error: 'Window record not found' };

        const newName = (msg.name || '').trim();
        rec.name = newName;
        rec.updatedAt = Date.now();
        rec.recoveryDismissed = false;

        let nativeSynced = false;
        let nativeError = null;

        if ((rec.status === 'open' || rec.status === 'name_lost') && rec.liveWindowId != null) {
          const resp = await setNativeWindowName({
            windowId: rec.liveWindowId,
            name: newName,
            fallbackUrls: (rec.tabs || []).map((t) => t.url),
            fallbackActiveUrl: rec.tabs?.[rec.activeTabIndex]?.url || '',
            fallbackTabCount: (rec.tabs || []).length,
          });
          if (resp.ok) {
            nativeSynced = true;
            cachedNativeWindows = null;
            rec.lastSyncedNativeName = newName;
            rec.status = 'open';
            rec.nameLost = false;
          } else {
            nativeError = resp.error || 'Native bridge not connected';
            if (!newName) {
              rec.lastSyncedNativeName = '';
              rec.status = 'open';
              rec.nameLost = false;
            }
          }
        }

        await saveStatePatch({ records: state.records });
        await updateToolbarBadge(state.records);
        return { ok: true, record: rec, nativeSynced, nativeError };
      });
    }

    case 'REAPPLY_NAME': {
      return enqueue(async () => {
        const state = await loadAllState();
        const rec = state.records.find((r) => r.id === msg.recordId);
        if (!rec || rec.liveWindowId == null || !(rec.name || '').trim()) {
          return { ok: false, error: 'Window is not open or has no saved name' };
        }
        const resp = await setNativeWindowName({
          windowId: rec.liveWindowId,
          name: rec.name.trim(),
          fallbackUrls: (rec.tabs || []).map((t) => t.url),
          fallbackActiveUrl: rec.tabs?.[rec.activeTabIndex]?.url || '',
          fallbackTabCount: (rec.tabs || []).length,
        });
        if (!resp.ok) {
          return { ok: false, error: resp.error || 'Native host unavailable' };
        }
        cachedNativeWindows = null;
        rec.status = 'open';
        rec.nameLost = false;
        rec.lastSyncedNativeName = rec.name.trim();
        rec.recoveryDismissed = false;
        await saveStatePatch({ records: state.records });
        await updateToolbarBadge(state.records);
        return { ok: true, record: rec };
      });
    }

    case 'REAPPLY_ALL_LOST_NAMES': {
      return enqueue(async () => {
        const state = await loadAllState();
        const targets = state.records.filter(
          (r) => r.status === 'name_lost' && r.liveWindowId != null && (r.name || '').trim()
        );
        if (targets.length === 0) return { ok: true, restoredCount: 0 };

        const batch = await setMultipleNativeWindowNames(
          targets.map((rec) => ({
            windowId: rec.liveWindowId,
            name: rec.name.trim(),
            fallbackUrls: (rec.tabs || []).map((t) => t.url),
            fallbackActiveUrl: rec.tabs?.[rec.activeTabIndex]?.url || '',
            fallbackTabCount: (rec.tabs || []).length,
          }))
        );
        if (!batch.ok) {
          return { ok: false, error: batch.error || 'Native host unavailable' };
        }

        cachedNativeWindows = null;
        let restoredCount = 0;
        targets.forEach((rec, idx) => {
          const res = batch.results?.[idx];
          if (res?.ok) {
            rec.status = 'open';
            rec.nameLost = false;
            rec.lastSyncedNativeName = rec.name.trim();
            rec.recoveryDismissed = false;
            restoredCount += 1;
          }
        });

        await saveStatePatch({ records: state.records });
        await updateToolbarBadge(state.records);
        return { ok: true, restoredCount };
      });
    }

    case 'RELAUNCH_RECORD': {
      return enqueue(async () => {
        const state = await loadAllState();
        const rec = state.records.find((r) => r.id === msg.recordId);
        if (!rec) return { ok: false, error: 'Window record not found' };

        if ((rec.status === 'open' || rec.status === 'name_lost') && rec.liveWindowId != null) {
          await chrome.windows.update(rec.liveWindowId, { focused: true }).catch(() => {});
          return { ok: true, alreadyOpen: true, windowId: rec.liveWindowId };
        }

        const result = await relaunchWindowSpec(rec, {
          existingRecordId: rec.id,
          restoreBounds: state.settings.restoreWindowBounds !== false,
          focused: true,
        });
        return { ok: true, ...result };
      });
    }

    case 'RELAUNCH_RECORDS': {
      return enqueue(async () => {
        const ids = Array.isArray(msg.recordIds) ? msg.recordIds : [];
        const state = await loadAllState();
        const targets = ids
          .map((id) => state.records.find((r) => r.id === id))
          .filter((r) => r && r.status !== 'open' && r.status !== 'name_lost');

        const launched = [];
        for (let i = 0; i < targets.length; i++) {
          const rec = targets[i];
          const isLast = i === targets.length - 1;
          const res = await relaunchWindowSpec(rec, {
            existingRecordId: rec.id,
            restoreBounds: state.settings.restoreWindowBounds !== false,
            focused: isLast,
          });
          launched.push(res);
        }
        return { ok: true, launchedCount: launched.length, launched };
      });
    }

    case 'RELAUNCH_ALL_MISSING': {
      return enqueue(async () => {
        const state = await loadAllState();
        const onlyNamed = msg.onlyNamed !== false;
        const targets = state.records.filter((r) => {
          if (r.status !== 'missing') return false;
          if (r.recoveryDismissed) return false;
          if (onlyNamed) return Boolean((r.name || '').trim() || r.pinned);
          return true;
        });

        const launched = [];
        for (let i = 0; i < targets.length; i++) {
          const rec = targets[i];
          const isLast = i === targets.length - 1;
          const res = await relaunchWindowSpec(rec, {
            existingRecordId: rec.id,
            restoreBounds: state.settings.restoreWindowBounds !== false,
            focused: isLast,
          });
          launched.push(res);
        }
        return { ok: true, launchedCount: launched.length, launched };
      });
    }

    case 'FOCUS_RECORD': {
      const state = await loadAllState();
      const rec = state.records.find((r) => r.id === msg.recordId);
      if (!rec || rec.liveWindowId == null) {
        return { ok: false, error: 'Window is not currently open' };
      }
      await chrome.windows.update(rec.liveWindowId, { focused: true });
      if (typeof msg.tabIndex === 'number') {
        const tabs = await chrome.tabs.query({ windowId: rec.liveWindowId });
        const target = tabs.find((t) => t.index === msg.tabIndex);
        if (target) {
          await chrome.tabs.update(target.id, { active: true });
        }
      }
      return { ok: true };
    }

    case 'OPEN_SINGLE_TAB': {
      if (!msg.url) return { ok: false, error: 'Missing URL' };
      await chrome.tabs.create({ url: sanitizeUrlForRestore(msg.url), active: true });
      return { ok: true };
    }

    case 'TOGGLE_PIN_RECORD': {
      return enqueue(async () => {
        const state = await loadAllState();
        const rec = state.records.find((r) => r.id === msg.recordId);
        if (!rec) return { ok: false, error: 'Window record not found' };
        rec.pinned = !rec.pinned;
        await saveStatePatch({ records: state.records });
        return { ok: true, pinned: rec.pinned };
      });
    }

    case 'DELETE_RECORD': {
      return enqueue(async () => {
        const state = await loadAllState();
        const next = state.records.filter((r) => r.id !== msg.recordId);
        await saveStatePatch({ records: next });
        await updateToolbarBadge(next);
        return { ok: true };
      });
    }

    case 'DELETE_RECORDS': {
      return enqueue(async () => {
        const idSet = new Set(Array.isArray(msg.recordIds) ? msg.recordIds : []);
        const state = await loadAllState();
        const next = state.records.filter((r) => !idSet.has(r.id));
        const deletedCount = state.records.length - next.length;
        await saveStatePatch({ records: next });
        await updateToolbarBadge(next);
        return { ok: true, deletedCount };
      });
    }

    case 'DISMISS_RECOVERY': {
      return enqueue(async () => {
        const state = await loadAllState();
        for (const r of state.records) {
          if (r.status === 'missing') {
            r.status = 'closed';
            r.recoveryDismissed = true;
          } else if (r.status === 'name_lost') {
            r.recoveryDismissed = true;
          }
        }
        await saveStatePatch({ records: state.records });
        await updateToolbarBadge(state.records);
        return { ok: true };
      });
    }

    case 'CLEAR_CLOSED_UNNAMED': {
      return enqueue(async () => {
        const state = await loadAllState();
        const next = state.records.filter((r) => {
          if (r.status === 'open' || r.status === 'name_lost') return true;
          if (r.pinned || (r.name || '').trim()) return true;
          return false;
        });
        const removedCount = state.records.length - next.length;
        await saveStatePatch({ records: next });
        await updateToolbarBadge(next);
        return { ok: true, removedCount };
      });
    }

    case 'TAKE_SNAPSHOT': {
      return enqueue(async () => {
        const res = await takeSnapshot({ label: (msg.label || '').trim(), kind: 'manual', onlyIfChanged: false });
        return { ok: true, ...res };
      });
    }

    case 'RESTORE_SNAPSHOT_WINDOW': {
      return enqueue(async () => {
        const state = await loadAllState();
        const snap = state.snapshots.find((s) => s.id === msg.snapshotId);
        const winSpec = snap?.windows?.find((w) => w.id === msg.windowId);
        if (!winSpec) return { ok: false, error: 'Snapshot window not found' };
        const reusableId = findReusableClosedRecordId(state.records, winSpec.id);
        const res = await relaunchWindowSpec(winSpec, {
          existingRecordId: reusableId,
          restoreBounds: state.settings.restoreWindowBounds !== false,
          focused: true,
        });
        return { ok: true, ...res };
      });
    }

    case 'RESTORE_FULL_SNAPSHOT': {
      return enqueue(async () => {
        const state = await loadAllState();
        const snap = state.snapshots.find((s) => s.id === msg.snapshotId);
        if (!snap) return { ok: false, error: 'Snapshot not found' };
        const launched = [];
        for (let i = 0; i < snap.windows.length; i++) {
          const winSpec = snap.windows[i];
          const latestState = await loadAllState();
          const reusableId = findReusableClosedRecordId(latestState.records, winSpec.id);
          const res = await relaunchWindowSpec(winSpec, {
            existingRecordId: reusableId,
            restoreBounds: state.settings.restoreWindowBounds !== false,
            focused: i === snap.windows.length - 1,
          });
          launched.push(res);
        }
        return { ok: true, launchedCount: launched.length };
      });
    }

    case 'DELETE_SNAPSHOT': {
      return enqueue(async () => {
        const state = await loadAllState();
        const next = state.snapshots.filter((s) => s.id !== msg.snapshotId);
        await saveStatePatch({ snapshots: next });
        return { ok: true };
      });
    }

    case 'UPDATE_SETTINGS': {
      return enqueue(async () => {
        const state = await loadAllState();
        const nextSettings = {
          ...DEFAULT_SETTINGS,
          ...state.settings,
          ...(msg.patch || {}),
        };
        await saveStatePatch({ settings: nextSettings });
        await ensureAlarms(nextSettings);
        if (nextSettings.recoveryMode === RECOVERY_MODES.AUTO_RENAME) {
          await runSync({ forceNative: true });
        }
        return { ok: true, settings: nextSettings };
      });
    }

    case 'TEST_NATIVE_BRIDGE': {
      cachedNativeWindows = null;
      const ping = await pingNativeHost();
      const list = ping.ok ? await listNativeWindows() : null;
      const state = await loadAllState();
      const now = Date.now();
      const nextBridge = {
        connected: Boolean(ping.ok),
        hostVersion: ping.hostVersion || null,
        chromeRunning: ping.chromeRunning !== false,
        lastCheckedAt: now,
        lastError: ping.ok ? null : (ping.error || 'Native host unreachable'),
      };
      await saveStatePatch({ meta: { ...state.meta, bridge: nextBridge } });
      return {
        ok: Boolean(ping.ok),
        bridge: nextBridge,
        detectedChromeWindows: list?.ok ? list.windows.length : 0,
        error: ping.ok ? null : nextBridge.lastError,
      };
    }

    case 'EXPORT_DATA': {
      const state = await loadAllState();
      return {
        ok: true,
        bundle: {
          app: 'WindowKeeper',
          schemaVersion: 1,
          exportedAt: new Date().toISOString(),
          settings: state.settings,
          records: state.records,
          snapshots: state.snapshots,
        },
      };
    }

    case 'IMPORT_DATA': {
      return enqueue(async () => {
        const parsed = validateImportBundle(msg.bundle);
        const state = await loadAllState();
        const byId = new Map(state.records.map((r) => [r.id, r]));
        let added = 0;
        for (const rec of parsed.records) {
          if (!byId.has(rec.id)) {
            byId.set(rec.id, rec);
            added += 1;
          }
        }
        const snapById = new Map(state.snapshots.map((s) => [s.id, s]));
        for (const s of parsed.snapshots) {
          if (!snapById.has(s.id)) snapById.set(s.id, s);
        }
        const mergedRecords = Array.from(byId.values());
        const mergedSnapshots = Array.from(snapById.values())
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
          .slice(0, state.settings.maxSnapshots || 30);

        await saveStatePatch({
          records: mergedRecords,
          snapshots: mergedSnapshots,
          ...(parsed.settings ? { settings: parsed.settings } : {}),
        });
        return { ok: true, importedRecords: added };
      });
    }

    default:
      return { ok: false, error: `Unknown message type: ${msg?.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
