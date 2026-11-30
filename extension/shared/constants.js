export const EXTENSION_ID = 'mplhohaeppgodnbgehkfnfioddbcingd';
export const NATIVE_HOST_NAME = 'com.windowkeeper.host';

export const STORAGE_KEYS = {
  RECORDS: 'wk_records',
  SNAPSHOTS: 'wk_snapshots',
  SETTINGS: 'wk_settings',
  META: 'wk_meta',
};

export const ALARM_NAMES = {
  SYNC_HEARTBEAT: 'wk_sync_heartbeat',
  AUTO_SNAPSHOT: 'wk_auto_snapshot',
  PRUNE_OLD: 'wk_prune_old',
};

export const RECOVERY_MODES = {
  BANNER: 'banner',
  AUTO_RENAME: 'auto_rename',
};

export const TRACKING_SCOPES = {
  ALL: 'all',
  NAMED_ONLY: 'named_only',
};

export const DEFAULT_SETTINGS = {
  recoveryMode: RECOVERY_MODES.BANNER, // Default: banner with 1-click Re-apply Names & Relaunch
  trackingScope: TRACKING_SCOPES.ALL,  // Default: track every open window (named + unnamed)
  autoPruneUnnamedDays: 7,             // Auto-prune closed unnamed windows older than 7 days (0 = never)
  maxSnapshots: 30,                    // Rolling point-in-time snapshots
  snapshotIntervalMinutes: 15,         // Periodic snapshot frequency when state changes
  restoreWindowBounds: true,           // Restore window top/left/width/height on relaunch
};

export const TAB_GROUP_COLORS = {
  grey:   { bg: '#5f6368', tint: 'rgba(95, 99, 104, 0.16)',   text: '#5f6368', darkText: '#bdc1c6' },
  blue:   { bg: '#1a73e8', tint: 'rgba(26, 115, 232, 0.16)',  text: '#1967d2', darkText: '#8ab4f8' },
  red:    { bg: '#d93025', tint: 'rgba(217, 48, 37, 0.16)',   text: '#c5221f', darkText: '#f28b82' },
  yellow: { bg: '#f9ab00', tint: 'rgba(249, 171, 0, 0.18)',   text: '#b06000', darkText: '#fdd663' },
  green:  { bg: '#1e8e3e', tint: 'rgba(30, 142, 62, 0.16)',   text: '#137333', darkText: '#81c995' },
  pink:   { bg: '#e52592', tint: 'rgba(229, 37, 146, 0.16)',  text: '#b80672', darkText: '#ff8bcb' },
  purple: { bg: '#9334e6', tint: 'rgba(147, 52, 230, 0.16)',  text: '#7627bb', darkText: '#c58af9' },
  cyan:   { bg: '#12b5cb', tint: 'rgba(18, 181, 203, 0.16)',  text: '#007b83', darkText: '#78d9ec' },
  orange: { bg: '#fa903e', tint: 'rgba(250, 144, 62, 0.18)',  text: '#c26401', darkText: '#fcad70' },
};

export const BLANK_URLS = new Set([
  '',
  'about:blank',
  'chrome://newtab/',
  'chrome://newtab',
  'chrome://new-tab-page/',
  'chrome://new-tab-page',
]);
