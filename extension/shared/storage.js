import { DEFAULT_SETTINGS, STORAGE_KEYS } from './constants.js';

export async function loadAllState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.RECORDS,
    STORAGE_KEYS.SNAPSHOTS,
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.META,
  ]);

  return {
    records: Array.isArray(data[STORAGE_KEYS.RECORDS]) ? data[STORAGE_KEYS.RECORDS] : [],
    snapshots: Array.isArray(data[STORAGE_KEYS.SNAPSHOTS]) ? data[STORAGE_KEYS.SNAPSHOTS] : [],
    settings: {
      ...DEFAULT_SETTINGS,
      ...(data[STORAGE_KEYS.SETTINGS] || {}),
    },
    meta: {
      lastSyncAt: 0,
      lastHeartbeatAt: 0,
      lastSnapshotFingerprint: '',
      bridge: {
        connected: false,
        hostVersion: null,
        chromeRunning: true,
        lastCheckedAt: 0,
        lastError: null,
      },
      ...(data[STORAGE_KEYS.META] || {}),
    },
  };
}

export async function saveStatePatch(patch) {
  const payload = {};
  if ('records' in patch) payload[STORAGE_KEYS.RECORDS] = patch.records;
  if ('snapshots' in patch) payload[STORAGE_KEYS.SNAPSHOTS] = patch.snapshots;
  if ('settings' in patch) payload[STORAGE_KEYS.SETTINGS] = patch.settings;
  if ('meta' in patch) payload[STORAGE_KEYS.META] = patch.meta;
  await chrome.storage.local.set(payload);
}

export async function detectBrowserRestart() {
  try {
    const res = await chrome.storage.session.get('wk_browser_session_id');
    if (res && res.wk_browser_session_id) {
      return false;
    }
    const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await chrome.storage.session.set({ wk_browser_session_id: sessionId });
    return true;
  } catch {
    return false;
  }
}

export function validateImportBundle(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid JSON structure.');
  }
  const records = Array.isArray(raw.records) ? raw.records : null;
  const snapshots = Array.isArray(raw.snapshots) ? raw.snapshots : [];
  if (!records) {
    throw new Error('Backup file is missing the "records" array.');
  }
  const sanitizedRecords = records
    .filter((r) => r && typeof r === 'object' && typeof r.id === 'string')
    .map((r) => ({
      ...r,
      status: r.status === 'open' || r.status === 'name_lost' ? 'closed' : (r.status || 'closed'),
      liveWindowId: null,
      focused: false,
      nameLost: false,
      tabs: Array.isArray(r.tabs) ? r.tabs : [],
      tabGroups: Array.isArray(r.tabGroups) ? r.tabGroups : [],
    }));

  return {
    records: sanitizedRecords,
    snapshots: snapshots.filter((s) => s && typeof s === 'object' && Array.isArray(s.windows)),
    settings: raw.settings && typeof raw.settings === 'object' ? { ...DEFAULT_SETTINGS, ...raw.settings } : null,
  };
}
