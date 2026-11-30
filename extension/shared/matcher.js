import { BLANK_URLS, RECOVERY_MODES, TRACKING_SCOPES } from './constants.js';

export function normalizeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  return url.trim();
}

export function normalizeUrlForMatch(url) {
  const raw = normalizeUrl(url);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    let path = parsed.pathname;
    if (path.length > 1 && path.endsWith('/')) {
      path = path.slice(0, -1);
    }
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return raw.replace(/#.*$/, '').replace(/\/$/, '');
  }
}

export function extractOriginHost(url) {
  const raw = normalizeUrl(url);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return '';
  }
}

export function isBlankUrl(url) {
  const raw = normalizeUrl(url).toLowerCase();
  return BLANK_URLS.has(raw);
}

export function getTabUrl(tab) {
  if (!tab) return '';
  return normalizeUrl(tab.url || tab.pendingUrl || '');
}

export function isMeaningfulWindow(tabs) {
  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  if (tabs.length > 1) return true;
  return !isBlankUrl(getTabUrl(tabs[0]));
}

/**
 * Multi-profile-safe matching of one Chrome extension window to Chrome's
 * macOS AppleScript/JXA window list (which spans all Chrome profiles).
 */
export function matchNativeWindow(chromeWin, nativeWindows) {
  if (!chromeWin || !Array.isArray(nativeWindows) || nativeWindows.length === 0) {
    return null;
  }

  const wantedMode = chromeWin.incognito ? 'incognito' : 'normal';
  const wantedId = String(chromeWin.id);

  // Priority 1: Exact SessionID match (unique across all profiles in one Chrome process)
  const idMatch = nativeWindows.find(
    (nw) => String(nw.id) === wantedId && (!nw.mode || nw.mode === wantedMode)
  );
  if (idMatch) return idMatch;

  const chromeUrls = (chromeWin.tabs || []).map((t) => getTabUrl(t).slice(0, 512));
  const sameMode = nativeWindows.filter((nw) => !nw.mode || nw.mode === wantedMode);

  // Priority 2: Exact ordered URL sequence match (unique only)
  if (chromeUrls.length > 0) {
    const exactMatches = sameMode.filter((nw) => {
      const nwUrls = Array.isArray(nw.urls) ? nw.urls.map((u) => normalizeUrl(u).slice(0, 512)) : [];
      if (nwUrls.length !== chromeUrls.length) return false;
      for (let i = 0; i < chromeUrls.length; i++) {
        if (nwUrls[i] !== chromeUrls[i]) return false;
      }
      return true;
    });
    if (exactMatches.length === 1) return exactMatches[0];
  }

  // Priority 3: Active tab URL + tab count match (unique only)
  const activeTab = (chromeWin.tabs || []).find((t) => t.active);
  const activeUrl = getTabUrl(activeTab).slice(0, 512);
  if (activeUrl && !isBlankUrl(activeUrl)) {
    const fpMatches = sameMode.filter(
      (nw) => nw.tabCount === chromeUrls.length && normalizeUrl(nw.activeUrl).slice(0, 512) === activeUrl
    );
    if (fpMatches.length === 1) return fpMatches[0];
  }

  return null;
}

function multisetJaccard(arrA, arrB) {
  if (arrA.length === 0 && arrB.length === 0) return 0;
  const countsA = new Map();
  const countsB = new Map();
  for (const item of arrA) countsA.set(item, (countsA.get(item) || 0) + 1);
  for (const item of arrB) countsB.set(item, (countsB.get(item) || 0) + 1);

  let intersection = 0;
  let union = 0;
  const keys = new Set([...countsA.keys(), ...countsB.keys()]);
  for (const key of keys) {
    const a = countsA.get(key) || 0;
    const b = countsB.get(key) || 0;
    intersection += Math.min(a, b);
    union += Math.max(a, b);
  }
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes similarity score [0, 1] between two tab lists.
 * Designed to recognize a restored window after crash or Cmd+Shift+T even if
 * a tab redirected or a tab was added/removed.
 */
export function computeTabSimilarity(tabsA, tabsB) {
  const urlsA = (tabsA || []).map(getTabUrl).filter((u) => u && !isBlankUrl(u)).map(normalizeUrlForMatch);
  const urlsB = (tabsB || []).map(getTabUrl).filter((u) => u && !isBlankUrl(u)).map(normalizeUrlForMatch);

  if (urlsA.length === 0 || urlsB.length === 0) return 0;

  // Single-tab windows must match exact normalized URL to prevent false merges
  if (urlsA.length === 1 && urlsB.length === 1) {
    return urlsA[0] === urlsB[0] ? 1.0 : 0;
  }

  const urlScore = multisetJaccard(urlsA, urlsB);
  const hostsA = urlsA.map(extractOriginHost).filter(Boolean);
  const hostsB = urlsB.map(extractOriginHost).filter(Boolean);
  const hostScore = multisetJaccard(hostsA, hostsB);

  const minLen = Math.min(urlsA.length, urlsB.length);
  let orderedHits = 0;
  for (let i = 0; i < minLen; i++) {
    if (urlsA[i] === urlsB[i]) orderedHits += 1;
  }
  const orderScore = minLen > 0 ? orderedHits / Math.max(urlsA.length, urlsB.length) : 0;

  return urlScore * 0.75 + hostScore * 0.15 + orderScore * 0.1;
}

export function serializeLiveWindow(chromeWin, tabGroupsById = new Map()) {
  const tabs = (chromeWin.tabs || [])
    .slice()
    .sort((a, b) => a.index - b.index);

  const usedGroupIds = new Set();
  const serializedTabs = tabs.map((tab, idx) => {
    const groupId = typeof tab.groupId === 'number' && tab.groupId >= 0 ? tab.groupId : -1;
    if (groupId >= 0) usedGroupIds.add(groupId);
    return {
      url: getTabUrl(tab),
      title: tab.title || getTabUrl(tab) || 'New Tab',
      pinned: Boolean(tab.pinned),
      active: Boolean(tab.active),
      index: idx,
      groupKey: groupId >= 0 ? `g_${groupId}` : null,
    };
  });

  const serializedGroups = [];
  for (const groupId of usedGroupIds) {
    const g = tabGroupsById.get(groupId);
    serializedGroups.push({
      key: `g_${groupId}`,
      title: g?.title || '',
      color: g?.color || 'grey',
      collapsed: Boolean(g?.collapsed),
    });
  }

  const activeIdx = Math.max(0, serializedTabs.findIndex((t) => t.active));
  const bounds = {
    left: typeof chromeWin.left === 'number' ? chromeWin.left : undefined,
    top: typeof chromeWin.top === 'number' ? chromeWin.top : undefined,
    width: typeof chromeWin.width === 'number' ? chromeWin.width : undefined,
    height: typeof chromeWin.height === 'number' ? chromeWin.height : undefined,
  };

  return {
    liveWindowId: chromeWin.id,
    focused: Boolean(chromeWin.focused),
    state: chromeWin.state || 'normal',
    bounds,
    activeTabIndex: activeIdx,
    tabs: serializedTabs,
    tabGroups: serializedGroups,
  };
}

export function generateRecordId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `win_${crypto.randomUUID()}`;
  }
  return `win_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Pure, deterministic reconciliation engine for WindowKeeper.
 *
 * Keeps named & tracked windows crash-safe across restarts, Cmd+Shift+T,
 * and native macOS Name Window changes.
 */
export function reconcileInventory({
  liveWindows,
  existingRecords,
  nativeMap, // Map<chromeWinId, nativeWinInfo> | null (null when native bridge unavailable)
  browserRestarted = false,
  lastHeartbeatAt = 0,
  settings = {},
  now = Date.now(),
  idGenerator = generateRecordId,
}) {
  const recoveryMode = settings.recoveryMode || RECOVERY_MODES.BANNER;
  const trackingScope = settings.trackingScope || TRACKING_SCOPES.ALL;
  const SHUTDOWN_BURST_MS = 12000;
  const LATE_LOAD_WINDOW_MS = 30000;

  // Deep clone existing records so caller state is never mutated in-place
  const records = (existingRecords || []).map((r) => ({
    ...r,
    tabs: Array.isArray(r.tabs) ? r.tabs.map((t) => ({ ...t })) : [],
    tabGroups: Array.isArray(r.tabGroups) ? r.tabGroups.map((g) => ({ ...g })) : [],
    bounds: r.bounds ? { ...r.bounds } : undefined,
  }));

  const matchedRecordIds = new Set();
  const matchedLiveIds = new Set();
  const droppedPlaceholderIds = new Set();
  const liveToRecord = new Map(); // liveWindowId -> { record, fromClosedOrRestart }

  const liveById = new Map(liveWindows.map((w) => [w.liveWindowId, w]));

  // Pass 1: Match open/name_lost records by liveWindowId (only within the SAME Chrome run)
  if (!browserRestarted) {
    for (const rec of records) {
      if ((rec.status === 'open' || rec.status === 'name_lost') && rec.liveWindowId != null) {
        const live = liveById.get(rec.liveWindowId);
        if (live && !matchedLiveIds.has(live.liveWindowId)) {
          matchedRecordIds.add(rec.id);
          matchedLiveIds.add(live.liveWindowId);
          liveToRecord.set(live.liveWindowId, { record: rec, fromClosedOrRestart: false });
        }
      }
    }
  }

  // Pass 1B: Late-load re-association (prevents async Cmd+Shift+T / startup blank-tab race!)
  // If a live window was first seen blank/loading (creating an unnamed placeholder) and now has
  // real tabs matching an unmatched closed/missing record, re-link it to that saved record.
  if (!browserRestarted) {
    for (const [liveId, entry] of Array.from(liveToRecord.entries())) {
      const placeholder = entry.record;
      const live = liveById.get(liveId);
      const isUnnamedPlaceholder =
        !(placeholder.name || '').trim() &&
        !placeholder.pinned &&
        (!isMeaningfulWindow(placeholder.tabs) || (now - (placeholder.createdAt || 0) <= LATE_LOAD_WINDOW_MS));

      if (!isUnnamedPlaceholder || !isMeaningfulWindow(live.tabs)) continue;

      let bestSaved = null;
      let bestRank = 0;
      for (const candidate of records) {
        if (matchedRecordIds.has(candidate.id) || candidate.id === placeholder.id) continue;
        if (candidate.status !== 'closed' && candidate.status !== 'missing') continue;
        if (!isMeaningfulWindow(candidate.tabs)) continue;
        const sim = computeTabSimilarity(live.tabs, candidate.tabs);
        if (sim >= 0.7) {
          const rank = sim + ((candidate.name || '').trim() ? 0.05 : 0) + (candidate.status === 'missing' ? 0.03 : 0);
          if (rank > bestRank) {
            bestRank = rank;
            bestSaved = candidate;
          }
        }
      }

      if (bestSaved) {
        droppedPlaceholderIds.add(placeholder.id);
        matchedRecordIds.delete(placeholder.id);
        matchedRecordIds.add(bestSaved.id);
        liveToRecord.set(liveId, { record: bestSaved, fromClosedOrRestart: true });
      }
    }
  }

  // Pass 2: Match remaining live windows to unmatched records (crash recovery / Cmd+Shift+T / restart)
  const unmatchedLive = liveWindows.filter((w) => !matchedLiveIds.has(w.liveWindowId));
  const unmatchedRecords = records.filter(
    (r) => !matchedRecordIds.has(r.id) && !droppedPlaceholderIds.has(r.id)
  );

  // Pass 2A: Exact native givenName match (when Chrome preserved the native name across restart)
  for (const live of unmatchedLive) {
    if (matchedLiveIds.has(live.liveWindowId)) continue;
    const nativeInfo = nativeMap ? nativeMap.get(live.liveWindowId) : null;
    const nativeName = nativeInfo?.givenName?.trim() || '';
    if (!nativeName) continue;

    const nameCandidates = unmatchedRecords.filter(
      (r) => !matchedRecordIds.has(r.id) && (r.name || '').trim() === nativeName
    );
    if (nameCandidates.length === 0) continue;

    nameCandidates.sort((a, b) => {
      const simDiff = computeTabSimilarity(live.tabs, b.tabs) - computeTabSimilarity(live.tabs, a.tabs);
      if (Math.abs(simDiff) > 0.05) return simDiff;
      return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
    });

    const best = nameCandidates[0];
    matchedRecordIds.add(best.id);
    matchedLiveIds.add(live.liveWindowId);
    liveToRecord.set(live.liveWindowId, { record: best, fromClosedOrRestart: true });
  }

  // Pass 2B: Greedy best-first tab-set similarity matching (catches Chrome crash restores & Cmd+Shift+T that dropped native names!)
  const candidatePairs = [];
  for (const live of liveWindows) {
    if (matchedLiveIds.has(live.liveWindowId)) continue;
    if (!isMeaningfulWindow(live.tabs)) continue;

    for (const rec of records) {
      if (matchedRecordIds.has(rec.id) || droppedPlaceholderIds.has(rec.id)) continue;
      if (!isMeaningfulWindow(rec.tabs)) continue;

      const sim = computeTabSimilarity(live.tabs, rec.tabs);
      if (sim >= 0.55) {
        const namedBonus = (rec.name || '').trim() ? 0.04 : 0;
        const wasOpenBonus = rec.status === 'open' || rec.status === 'name_lost' || rec.status === 'missing' ? 0.03 : 0;
        candidatePairs.push({
          live,
          rec,
          sim,
          rank: sim + namedBonus + wasOpenBonus,
        });
      }
    }
  }

  candidatePairs.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return (b.rec.lastSeenAt || 0) - (a.rec.lastSeenAt || 0);
  });

  for (const pair of candidatePairs) {
    if (matchedLiveIds.has(pair.live.liveWindowId) || matchedRecordIds.has(pair.rec.id)) {
      continue;
    }
    matchedLiveIds.add(pair.live.liveWindowId);
    matchedRecordIds.add(pair.rec.id);
    liveToRecord.set(pair.live.liveWindowId, { record: pair.rec, fromClosedOrRestart: true });
  }

  // Update matched records & detect lost names
  const autoRenameQueue = [];

  for (const [liveId, { record, fromClosedOrRestart }] of liveToRecord.entries()) {
    const live = liveById.get(liveId);
    const nativeInfo = nativeMap ? nativeMap.get(liveId) : null;
    const nativeAvailable = nativeMap !== null && nativeInfo != null;
    const nativeName = nativeAvailable ? (nativeInfo.givenName || '').trim() : null;
    const savedName = (record.name || '').trim();

    record.liveWindowId = live.liveWindowId;
    record.focused = live.focused;
    record.state = live.state;
    if (live.bounds) record.bounds = live.bounds;
    record.lastSeenAt = now;
    record.closedAt = null;
    record.missingSince = null;

    // Blank-tab clobber guard: never overwrite a rich saved window with a single blank startup tab
    const liveMeaningful = isMeaningfulWindow(live.tabs);
    const recMeaningful = isMeaningfulWindow(record.tabs);
    if (liveMeaningful || !recMeaningful) {
      record.tabs = live.tabs;
      record.tabGroups = live.tabGroups;
      record.activeTabIndex = live.activeTabIndex;
      record.updatedAt = now;
    }

    if (nativeAvailable) {
      if (nativeName) {
        if (nativeName !== savedName) {
          record.name = nativeName;
        }
        record.lastSyncedNativeName = nativeName;
        record.status = 'open';
        record.nameLost = false;
        record.recoveryDismissed = false;
      } else if (savedName) {
        const shouldFlagLost =
          fromClosedOrRestart ||
          browserRestarted ||
          record.status === 'name_lost' ||
          !record.lastSyncedNativeName ||
          record.lastSyncedNativeName === savedName;

        if (shouldFlagLost) {
          record.status = 'name_lost';
          record.nameLost = true;
          if (fromClosedOrRestart || browserRestarted) {
            record.recoveryDismissed = false;
          }
          if (recoveryMode === RECOVERY_MODES.AUTO_RENAME) {
            autoRenameQueue.push({
              recordId: record.id,
              windowId: live.liveWindowId,
              name: savedName,
              fallbackUrls: live.tabs.map((t) => t.url),
              fallbackActiveUrl: live.tabs[live.activeTabIndex]?.url || '',
              fallbackTabCount: live.tabs.length,
            });
          }
        } else {
          record.status = 'open';
          record.nameLost = false;
        }
      } else {
        record.status = 'open';
        record.nameLost = false;
        record.lastSyncedNativeName = '';
      }
    } else {
      record.status = record.nameLost ? 'name_lost' : 'open';
    }
  }

  // Pass 3: Create new records for newly discovered open windows
  // Always keep currently open windows visible (even in named_only mode) so the user can 1-click name them;
  // named_only drops unnamed unpinned windows once they close.
  for (const live of liveWindows) {
    if (matchedLiveIds.has(live.liveWindowId)) continue;
    const nativeInfo = nativeMap ? nativeMap.get(live.liveWindowId) : null;
    const nativeName = nativeInfo ? (nativeInfo.givenName || '').trim() : '';

    const newRec = {
      id: idGenerator(),
      name: nativeName,
      lastSyncedNativeName: nativeName,
      status: 'open',
      nameLost: false,
      pinned: false,
      recoveryDismissed: false,
      liveWindowId: live.liveWindowId,
      focused: live.focused,
      state: live.state,
      bounds: live.bounds,
      activeTabIndex: live.activeTabIndex,
      tabs: live.tabs,
      tabGroups: live.tabGroups,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      closedAt: null,
      missingSince: null,
    };
    records.push(newRec);
    matchedRecordIds.add(newRec.id);
    matchedLiveIds.add(live.liveWindowId);
  }

  // Pass 4: Transition unmatched records that were previously open
  for (const rec of records) {
    if (matchedRecordIds.has(rec.id) || droppedPlaceholderIds.has(rec.id)) continue;

    if (rec.status === 'open' || rec.status === 'name_lost') {
      rec.liveWindowId = null;
      rec.focused = false;
      rec.nameLost = false;

      if (browserRestarted) {
        rec.status = 'missing';
        rec.missingSince = now;
        rec.closedAt = rec.closedAt || now;
        rec.recoveryDismissed = false;
      } else {
        rec.status = 'closed';
        rec.closedAt = now;
      }
    } else if (browserRestarted && rec.status === 'closed') {
      if (
        lastHeartbeatAt > 0 &&
        rec.closedAt &&
        Math.abs(lastHeartbeatAt - rec.closedAt) <= SHUTDOWN_BURST_MS
      ) {
        rec.status = 'missing';
        rec.missingSince = now;
        rec.recoveryDismissed = false;
      }
    }
  }

  // Clean up dropped placeholders, empty unnamed closed records, and unnamed closed records in named_only mode
  const cleanedRecords = records.filter((rec) => {
    if (droppedPlaceholderIds.has(rec.id)) return false;
    if (rec.status === 'open' || rec.status === 'name_lost') return true;
    const isProtected = rec.pinned || Boolean((rec.name || '').trim());
    if (isProtected) return true;
    if (trackingScope === TRACKING_SCOPES.NAMED_ONLY) return false;
    return isMeaningfulWindow(rec.tabs);
  });

  return {
    records: cleanedRecords,
    autoRenameQueue,
  };
}

export function computeWorkspaceFingerprint(records) {
  const open = (records || [])
    .filter((r) => r.status === 'open' || r.status === 'name_lost')
    .map((r) => ({
      id: r.id,
      name: r.name || '',
      tabs: (r.tabs || []).map((t) => `${t.pinned ? 'P:' : ''}${t.groupKey || ''}:${t.url}`),
      groups: (r.tabGroups || []).map((g) => `${g.key}:${g.title}:${g.color}:${g.collapsed}`),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify(open);
}
