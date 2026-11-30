import {
  DEFAULT_SETTINGS,
  EXTENSION_ID,
  RECOVERY_MODES,
  STORAGE_KEYS,
  TAB_GROUP_COLORS,
} from '../shared/constants.js';
import { extractHost, formatExactTime, formatRelativeTime, pluralize } from '../shared/time.js';

const INSTALL_CMD = './native-host/install.sh';

const ui = {
  view: 'windows',
  filter: 'all',
  search: '',
  selectMode: false,
  selectedIds: new Set(),
  expandedIds: new Set(),
  expandedSnapshotIds: new Set(),
  editingRecordId: null,
  bridgeNoticeDismissed: false,
  state: {
    records: [],
    snapshots: [],
    settings: { ...DEFAULT_SETTINGS },
    meta: { bridge: { connected: false } },
    currentWindowId: null,
    extensionId: EXTENSION_ID,
  },
};

const isFullMode = new URLSearchParams(window.location.search).get('mode') === 'full';
if (isFullMode) {
  document.body.classList.add('mode-full');
}

// ==================== Helpers ====================

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (response) => {
      const err = chrome.runtime.lastError;
      if (err) {
        resolve({ ok: false, error: err.message });
        return;
      }
      resolve(response || { ok: false, error: 'No response' });
    });
  });
}

let toastTimer = null;
function showToast(text, duration = 2400) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, duration);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function faviconUrl(pageUrl) {
  try {
    const u = new URL(chrome.runtime.getURL('/_favicon/'));
    u.searchParams.set('pageUrl', pageUrl || '');
    u.searchParams.set('size', '32');
    return u.toString();
  } catch {
    return '';
  }
}

function isDarkMode() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function groupStyle(colorName) {
  const palette = TAB_GROUP_COLORS[colorName] || TAB_GROUP_COLORS.grey;
  return {
    dot: palette.bg,
    bg: palette.tint,
    text: isDarkMode() ? palette.darkText : palette.text,
  };
}

// ==================== Data Fetching ====================

async function refreshState({ forceNative = false } = {}) {
  const syncBtn = document.getElementById('syncBtn');
  if (forceNative) syncBtn.classList.add('is-spinning');

  const res = await send(forceNative ? { type: 'SYNC_NOW' } : { type: 'GET_STATE', refresh: true });

  syncBtn.classList.remove('is-spinning');
  if (res.ok) {
    ui.state = {
      records: res.records || [],
      snapshots: res.snapshots || [],
      settings: { ...DEFAULT_SETTINGS, ...(res.settings || {}) },
      meta: res.meta || { bridge: { connected: false } },
      currentWindowId: res.currentWindowId ?? null,
      extensionId: res.extensionId || EXTENSION_ID,
    };
    renderAll();
  } else {
    showToast(`Sync error: ${res.error || 'Unknown'}`);
  }
}

// ==================== Sorting & Filtering ====================

function recordPriority(rec) {
  if (rec.status === 'name_lost') return 0;
  if (rec.status === 'missing' && ((rec.name || '').trim() || rec.pinned)) return 1;
  if (rec.liveWindowId != null && rec.liveWindowId === ui.state.currentWindowId) return 2;
  if (rec.status === 'open' && (rec.pinned || (rec.name || '').trim())) return 3;
  if (rec.status === 'open') return 4;
  if (rec.status === 'missing') return 5;
  if (rec.pinned || (rec.name || '').trim()) return 6;
  return 7;
}

function matchesSearch(rec, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  if ((rec.name || '').toLowerCase().includes(needle)) return true;
  if ((rec.tabGroups || []).some((g) => (g.title || '').toLowerCase().includes(needle))) return true;
  if ((rec.tabs || []).some((t) =>
    (t.title || '').toLowerCase().includes(needle) ||
    (t.url || '').toLowerCase().includes(needle)
  )) return true;
  return false;
}

function matchesFilter(rec, filter) {
  if (filter === 'open') return rec.status === 'open' || rec.status === 'name_lost';
  if (filter === 'recoverable') return rec.status === 'missing' || rec.status === 'closed';
  if (filter === 'named') return Boolean((rec.name || '').trim());
  return true;
}

function getFilteredRecords() {
  return ui.state.records
    .filter((r) => matchesFilter(r, ui.filter) && matchesSearch(r, ui.search))
    .slice()
    .sort((a, b) => {
      const pDiff = recordPriority(a) - recordPriority(b);
      if (pDiff !== 0) return pDiff;
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
      return (b.lastSeenAt || b.updatedAt || 0) - (a.lastSeenAt || a.updatedAt || 0);
    });
}

// ==================== Rendering ====================

function renderHeader() {
  const bridge = ui.state.meta?.bridge || {};
  const pill = document.getElementById('bridgeStatusBtn');
  const text = document.getElementById('bridgeStatusText');

  pill.classList.remove('status-pill--checking', 'status-pill--connected', 'status-pill--disconnected');
  if (bridge.connected) {
    pill.classList.add('status-pill--connected');
    text.textContent = 'Native Sync';
    pill.title = 'Connected to macOS Native Window Naming helper';
  } else {
    pill.classList.add('status-pill--disconnected');
    text.textContent = 'Setup Helper';
    pill.title = bridge.lastError || 'Click to configure macOS Native Window Naming helper';
  }

  document.getElementById('navWindowsBadge').textContent = String(ui.state.records.length);
  document.getElementById('navSnapshotsBadge').textContent = String(ui.state.snapshots.length);

  if (isFullMode) {
    document.getElementById('popoutBtn').classList.add('hidden');
  }
}

function renderBridgeNotice() {
  const bridge = ui.state.meta?.bridge || {};
  const el = document.getElementById('bridgeNotice');
  if (bridge.connected || ui.bridgeNoticeDismissed) {
    el.classList.add('hidden');
    return;
  }
  document.getElementById('installCmdPreview').textContent = INSTALL_CMD;
  el.classList.remove('hidden');
}

function renderRecoveryBanner() {
  const el = document.getElementById('recoveryBanner');
  const records = ui.state.records;

  const lostNameRecs = records.filter((r) => r.status === 'name_lost' && !r.recoveryDismissed);
  const missingNamedRecs = records.filter(
    (r) => r.status === 'missing' && !r.recoveryDismissed && ((r.name || '').trim() || r.pinned)
  );
  const missingAllRecs = records.filter((r) => r.status === 'missing' && !r.recoveryDismissed);

  if (lostNameRecs.length === 0 && missingAllRecs.length === 0) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }

  const parts = [];
  if (lostNameRecs.length > 0) {
    parts.push(`${pluralize(lostNameRecs.length, 'open window')} lost its Chrome name`);
  }
  if (missingAllRecs.length > 0) {
    const namedHint =
      missingNamedRecs.length > 0 && missingNamedRecs.length < missingAllRecs.length
        ? ` (${missingNamedRecs.length} named)`
        : '';
    parts.push(`${pluralize(missingAllRecs.length, 'window')} not reopened${namedHint}`);
  }

  const buttons = [];
  if (lostNameRecs.length > 0) {
    buttons.push(
      `<button class="btn btn--sm btn--amber" data-action="reapply-all-names">Re-apply ${pluralize(lostNameRecs.length, 'Lost Name')}</button>`
    );
  }
  if (missingNamedRecs.length > 0) {
    buttons.push(
      `<button class="btn btn--sm btn--primary" data-action="relaunch-missing-named">Relaunch ${pluralize(missingNamedRecs.length, 'Named Window')}</button>`
    );
  }
  if (missingAllRecs.length > missingNamedRecs.length) {
    buttons.push(
      `<button class="btn btn--sm btn--secondary" data-action="relaunch-missing-all">Relaunch All ${missingAllRecs.length}</button>`
    );
  }

  el.innerHTML = `
    <div class="recovery-head">
      <div>
        <div class="recovery-title">Recovery Ready</div>
        <div class="recovery-sub">${escapeHtml(parts.join(' · '))}</div>
      </div>
      <button class="text-btn text-btn--subtle" data-action="dismiss-recovery">Dismiss</button>
    </div>
    <div class="recovery-actions">${buttons.join('')}</div>
  `;
  el.classList.remove('hidden');
}

function renderFilterCounts() {
  const all = ui.state.records;
  const openCount = all.filter((r) => r.status === 'open' || r.status === 'name_lost').length;
  const closedCount = all.filter((r) => r.status === 'missing' || r.status === 'closed').length;
  const namedCount = all.filter((r) => Boolean((r.name || '').trim())).length;

  const setCount = (key, val) => {
    const node = document.querySelector(`.pill-n[data-count="${key}"]`);
    if (node) node.textContent = String(val);
  };
  setCount('all', all.length);
  setCount('open', openCount);
  setCount('recoverable', closedCount);
  setCount('named', namedCount);

  document.querySelectorAll('#filterPills .pill').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.filter === ui.filter);
  });

  const selectBtn = document.getElementById('selectModeBtn');
  selectBtn.classList.toggle('text-btn--active', ui.selectMode);
  selectBtn.textContent = ui.selectMode ? 'Cancel' : 'Select';
}

function renderTabTree(rec) {
  const tabs = rec.tabs || [];
  const groupsByKey = new Map((rec.tabGroups || []).map((g) => [g.key, g]));
  const isOpen = rec.status === 'open' || rec.status === 'name_lost';

  if (tabs.length === 0) {
    return `<div class="win-tabs-drawer"><span class="muted-text">No tabs recorded</span></div>`;
  }

  // Group contiguous tabs by groupKey for accurate visual order
  const sections = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i];
    const key = tab.groupKey || null;
    const prev = sections[sections.length - 1];
    if (prev && prev.groupKey === key) {
      prev.items.push({ tab, index: i });
    } else {
      sections.push({ groupKey: key, items: [{ tab, index: i }] });
    }
  }

  const htmlParts = sections.map((sec) => {
    const renderTabRow = ({ tab, index }, grouped) => {
      const title = tab.title || extractHost(tab.url) || tab.url || 'New Tab';
      const host = extractHost(tab.url);
      const fav = faviconUrl(tab.url);
      const actionAttr = isOpen
        ? `data-action="focus-tab" data-record-id="${escapeHtml(rec.id)}" data-tab-index="${index}"`
        : `data-action="open-single-tab" data-url="${escapeHtml(tab.url)}"`;
      return `
        <button class="tab-row ${grouped ? 'tab-row--grouped' : ''}" ${actionAttr} title="${escapeHtml(tab.url)}">
          <img class="tab-favicon" src="${escapeHtml(fav)}" alt="" loading="lazy" />
          ${tab.pinned ? '<span class="tab-pin-badge" title="Pinned tab">●</span>' : ''}
          <span class="tab-title">${escapeHtml(title)}</span>
          <span class="tab-host">${escapeHtml(host)}</span>
        </button>
      `;
    };

    if (sec.groupKey) {
      const g = groupsByKey.get(sec.groupKey) || { title: 'Group', color: 'grey', collapsed: false };
      const st = groupStyle(g.color);
      return `
        <div class="drawer-group">
          <div class="drawer-group-header">
            <span class="group-chip-dot" style="background:${st.dot}"></span>
            <span style="color:${st.text}">${escapeHtml(g.title || 'Untitled Group')}</span>
            <span class="muted-text">(${sec.items.length}${g.collapsed ? ', collapsed' : ''})</span>
          </div>
          ${sec.items.map((it) => renderTabRow(it, true)).join('')}
        </div>
      `;
    }

    return sec.items.map((it) => renderTabRow(it, false)).join('');
  });

  return `<div class="win-tabs-drawer">${htmlParts.join('')}</div>`;
}

function renderWindowCard(rec) {
  const isOpen = rec.status === 'open' || rec.status === 'name_lost';
  const isCurrent = isOpen && rec.liveWindowId != null && rec.liveWindowId === ui.state.currentWindowId;
  const isExpanded = ui.expandedIds.has(rec.id);
  const isEditing = ui.editingRecordId === rec.id;
  const hasName = Boolean((rec.name || '').trim());
  const tabCount = (rec.tabs || []).length;
  const groups = rec.tabGroups || [];
  const checked = ui.selectedIds.has(rec.id);

  const cardClasses = [
    'win-card',
    isCurrent ? 'win-card--current' : '',
    rec.status === 'name_lost' ? 'win-card--name-lost' : '',
    rec.status === 'missing' ? 'win-card--missing' : '',
    isExpanded ? 'is-expanded' : '',
  ].filter(Boolean).join(' ');

  const statusTag =
    rec.status === 'name_lost'
      ? `<span class="tag tag--amber">Name Lost</span>`
      : rec.status === 'missing'
        ? `<span class="tag tag--amber">Not Reopened</span>`
        : isCurrent
          ? `<span class="tag tag--current">This Window</span>`
          : '';

  const fallbackLabel =
    rec.tabs?.[rec.activeTabIndex]?.title ||
    rec.tabs?.[0]?.title ||
    'Unnamed Window';

  const nameControl = isEditing
    ? `<input
         class="win-name-input"
         type="text"
         value="${escapeHtml(rec.name || '')}"
         placeholder="Enter window name…"
         data-rename-input="${escapeHtml(rec.id)}"
         maxlength="120"
       />`
    : `<button
         class="win-name-btn ${hasName ? '' : 'win-name-btn--unnamed'}"
         data-action="start-rename"
         data-record-id="${escapeHtml(rec.id)}"
         title="${hasName ? 'Click to rename (syncs to Chrome Window → Name Window…)' : 'Click to give this window a name'}"
       >${escapeHtml(hasName ? rec.name : fallbackLabel)}</button>`;

  const timeLabel = isOpen
    ? `Synced ${formatRelativeTime(rec.lastSeenAt)}`
    : `${rec.status === 'missing' ? 'Lost' : 'Closed'} ${formatRelativeTime(rec.closedAt || rec.lastSeenAt)}`;

  const groupChipsHtml =
    groups.length > 0
      ? `<div class="group-chips">${groups
          .slice(0, 6)
          .map((g) => {
            const st = groupStyle(g.color);
            return `<span class="group-chip" style="background:${st.bg};color:${st.text}">
              <span class="group-chip-dot" style="background:${st.dot}"></span>
              ${escapeHtml(g.title || 'Group')}
            </span>`;
          })
          .join('')}${groups.length > 6 ? `<span class="group-chip" style="background:var(--surface-subtle);color:var(--text-muted)">+${groups.length - 6}</span>` : ''}</div>`
      : '';

  let primaryAction = '';
  if (rec.status === 'name_lost') {
    primaryAction = `<button class="btn btn--xs btn--amber" data-action="reapply-name" data-record-id="${escapeHtml(rec.id)}" title="Restore Chrome's native window name">Restore Name</button>`;
  } else if (isOpen) {
    primaryAction = isCurrent
      ? ''
      : `<button class="btn btn--xs btn--secondary" data-action="focus" data-record-id="${escapeHtml(rec.id)}">Focus</button>`;
  } else {
    primaryAction = `<button class="btn btn--xs btn--primary" data-action="relaunch" data-record-id="${escapeHtml(rec.id)}" title="Reopen window with all tabs, groups & native name">Relaunch</button>`;
  }

  const deleteBtn = !isOpen
    ? `<button class="card-icon-btn card-icon-btn--danger" data-action="delete" data-record-id="${escapeHtml(rec.id)}" title="Remove from inventory" aria-label="Delete">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4.5 6h11M8 6V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6m-6 0 .7 9.5a1.5 1.5 0 0 0 1.5 1.4h3.6a1.5 1.5 0 0 0 1.5-1.4L14 6" />
        </svg>
      </button>`
    : '';

  const checkboxHtml = ui.selectMode && !isOpen
    ? `<input type="checkbox" class="select-checkbox" data-action="toggle-select" data-record-id="${escapeHtml(rec.id)}" ${checked ? 'checked' : ''} />`
    : '';

  return `
    <article class="${cardClasses}" data-record-card="${escapeHtml(rec.id)}">
      <div class="win-card-main">
        ${checkboxHtml}
        <span class="win-status-dot win-status-dot--${escapeHtml(rec.status)}" title="${escapeHtml(rec.status)}"></span>
        <div class="win-info">
          <div class="win-title-row">
            ${nameControl}
            ${statusTag}
          </div>
          <div class="win-meta">
            <span>${pluralize(tabCount, 'tab')}</span>
            ${groups.length > 0 ? `<span class="meta-sep">·</span><span>${pluralize(groups.length, 'group')}</span>` : ''}
            <span class="meta-sep">·</span>
            <span>${escapeHtml(timeLabel)}</span>
          </div>
          ${groupChipsHtml}
        </div>
        <div class="win-actions">
          ${primaryAction}
          <button class="card-icon-btn ${rec.pinned ? 'is-pinned' : ''}" data-action="toggle-pin" data-record-id="${escapeHtml(rec.id)}" title="${rec.pinned ? 'Unpin from protected inventory' : 'Pin to keep forever'}" aria-label="Pin">
            <svg viewBox="0 0 20 20" fill="${rec.pinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12.5 3.5l4 4-2.5 2.5.5 3-3-1.5-3 3-.5-3-3-1.5 3-2.5L12.5 3.5z" />
              <path d="M7.5 12.5L4 16" />
            </svg>
          </button>
          ${deleteBtn}
          <button class="card-icon-btn" data-action="toggle-expand" data-record-id="${escapeHtml(rec.id)}" title="${isExpanded ? 'Hide tabs' : 'Inspect tabs & groups'}" aria-label="Toggle tabs">
            <svg class="expand-chevron" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5.5 7.5L10 12l4.5-4.5" />
            </svg>
          </button>
        </div>
      </div>
      ${isExpanded ? renderTabTree(rec) : ''}
    </article>
  `;
}

function renderBulkBar() {
  const bulkBar = document.getElementById('bulkBar');
  if (ui.selectMode && ui.view === 'windows') {
    const validSelected = Array.from(ui.selectedIds).filter((id) =>
      ui.state.records.some((r) => r.id === id && r.status !== 'open' && r.status !== 'name_lost')
    );
    ui.selectedIds = new Set(validSelected);
    document.getElementById('bulkCountText').textContent = `${validSelected.length} selected`;
    document.getElementById('bulkRelaunchBtn').disabled = validSelected.length === 0;
    document.getElementById('bulkDeleteBtn').disabled = validSelected.length === 0;
    bulkBar.classList.remove('hidden');
  } else {
    bulkBar.classList.add('hidden');
  }
}

function renderWindowsList() {
  const listEl = document.getElementById('windowList');
  const filtered = getFilteredRecords();

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">${ui.search ? 'No matching windows' : 'No windows in this view'}</div>
        <div>${ui.search ? 'Try clearing your search or switching filters.' : 'Open Chrome windows are automatically inventoried here.'}</div>
      </div>
    `;
  } else {
    listEl.innerHTML = filtered.map(renderWindowCard).join('');
  }

  // Focus inline rename input if active
  if (ui.editingRecordId) {
    const input = listEl.querySelector(`input[data-rename-input="${CSS.escape(ui.editingRecordId)}"]`);
    if (input) {
      input.focus();
      input.select();
    }
  }

  // Footer cleanup shortcut for closed unnamed windows
  const closedUnnamedCount = ui.state.records.filter(
    (r) => (r.status === 'closed' || r.status === 'missing') && !r.pinned && !(r.name || '').trim()
  ).length;
  const footer = document.getElementById('inventoryFooter');
  if (closedUnnamedCount > 0) {
    document.getElementById('inventoryFooterText').textContent =
      `${pluralize(closedUnnamedCount, 'closed unnamed window')} stored`;
    footer.classList.remove('hidden');
  } else {
    footer.classList.add('hidden');
  }

  renderBulkBar();
}

function renderSnapshots() {
  const listEl = document.getElementById('snapshotList');
  const snaps = ui.state.snapshots || [];

  if (snaps.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-title">No snapshots yet</div>
        <div>WindowKeeper automatically snapshots your workspace every 15 minutes and before restarts, or save one above right now.</div>
      </div>
    `;
    return;
  }

  listEl.innerHTML = snaps
    .map((snap) => {
      const expanded = ui.expandedSnapshotIds.has(snap.id);
      const kindTag =
        snap.kind === 'auto_restart'
          ? `<span class="tag tag--amber">Pre-Restart</span>`
          : snap.kind === 'manual'
            ? `<span class="tag tag--current">Manual</span>`
            : `<span class="tag tag--default">Auto</span>`;

      const winRows = expanded
        ? `<div class="snap-windows">${(snap.windows || [])
            .map((w) => {
              const title = (w.name || '').trim() || w.tabs?.[0]?.title || 'Unnamed Window';
              return `
                <div class="snap-win-row">
                  <div style="min-width:0;flex:1">
                    <div class="snap-win-name">${escapeHtml(title)}</div>
                    <div class="snap-win-meta">${pluralize((w.tabs || []).length, 'tab')}${w.tabGroups?.length ? ` · ${pluralize(w.tabGroups.length, 'group')}` : ''}</div>
                  </div>
                  <button class="btn btn--xs btn--secondary" data-action="restore-snap-win" data-snap-id="${escapeHtml(snap.id)}" data-win-id="${escapeHtml(w.id)}">Relaunch</button>
                </div>
              `;
            })
            .join('')}</div>`
        : '';

      return `
        <article class="snap-card">
          <div class="snap-head">
            <div class="snap-info">
              <div class="snap-title-row">
                <span class="snap-title">${escapeHtml(snap.label || 'Workspace Snapshot')}</span>
                ${kindTag}
              </div>
              <div class="snap-meta">
                ${pluralize(snap.windowCount || snap.windows?.length || 0, 'window')} · ${pluralize(snap.totalTabs || 0, 'tab')} · ${escapeHtml(formatExactTime(snap.createdAt))}
              </div>
            </div>
            <div class="win-actions">
              <button class="btn btn--xs btn--primary" data-action="restore-full-snap" data-snap-id="${escapeHtml(snap.id)}" title="Relaunch all windows from this snapshot">Restore All</button>
              <button class="card-icon-btn card-icon-btn--danger" data-action="delete-snap" data-snap-id="${escapeHtml(snap.id)}" title="Delete snapshot">
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M4.5 6h11M8 6V4.5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V6m-6 0 .7 9.5a1.5 1.5 0 0 0 1.5 1.4h3.6a1.5 1.5 0 0 0 1.5-1.4L14 6" />
                </svg>
              </button>
              <button class="card-icon-btn" data-action="toggle-snap" data-snap-id="${escapeHtml(snap.id)}" title="Inspect windows">
                <svg class="expand-chevron" style="${expanded ? 'transform:rotate(180deg)' : ''}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M5.5 7.5L10 12l4.5-4.5" />
                </svg>
              </button>
            </div>
          </div>
          ${winRows}
        </article>
      `;
    })
    .join('');
}

function renderSettings() {
  const s = ui.state.settings || DEFAULT_SETTINGS;
  document.querySelectorAll('input[name="recoveryMode"]').forEach((radio) => {
    radio.checked = radio.value === (s.recoveryMode || RECOVERY_MODES.BANNER);
  });
  document.getElementById('trackingScopeSelect').value = s.trackingScope || 'all';
  document.getElementById('pruneDaysSelect').value = String(s.autoPruneUnnamedDays ?? 7);
  document.getElementById('restoreBoundsToggle').checked = s.restoreWindowBounds !== false;

  const bridge = ui.state.meta?.bridge || {};
  document.getElementById('bridgeDetails').innerHTML = `
    <div><strong>Status:</strong> ${bridge.connected ? 'Connected (v' + escapeHtml(bridge.hostVersion || '1.0.0') + ')' : 'Not connected'}</div>
    <div><strong>Extension ID:</strong> <code>${escapeHtml(ui.state.extensionId)}</code></div>
    ${bridge.lastError ? `<div style="color:var(--amber)"><strong>Last error:</strong> ${escapeHtml(bridge.lastError)}</div>` : ''}
    <div><strong>Last sync:</strong> ${escapeHtml(formatRelativeTime(ui.state.meta?.lastSyncAt))}</div>
  `;
  document.getElementById('settingsInstallCmd').textContent = INSTALL_CMD;
}

function renderAll() {
  renderHeader();
  renderBridgeNotice();
  renderRecoveryBanner();
  renderFilterCounts();
  renderWindowsList();
  renderSnapshots();
  renderSettings();
}

function switchView(viewName) {
  ui.view = viewName;
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    const active = tab.dataset.view === viewName;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('is-active', v.id === `view-${viewName}`);
  });
  renderWindowsList();
}

// ==================== Inline Rename ====================

async function commitRename(recordId, newValue) {
  const rec = ui.state.records.find((r) => r.id === recordId);
  const trimmed = (newValue || '').trim();
  if (ui.editingRecordId === recordId) {
    ui.editingRecordId = null;
  }

  if (!rec || trimmed === (rec.name || '').trim()) {
    renderWindowsList();
    return;
  }

  const res = await send({ type: 'RENAME_RECORD', recordId, name: trimmed });
  if (res.ok) {
    if (res.nativeSynced) {
      showToast(trimmed ? `Renamed Chrome window to "${trimmed}"` : 'Cleared window name');
    } else if (trimmed) {
      showToast(`Saved "${trimmed}" (native helper offline)`);
    } else {
      showToast('Cleared window name');
    }
    await refreshState({ forceNative: false });
  } else {
    showToast(`Rename failed: ${res.error}`);
    renderWindowsList();
  }
}

// ==================== Event Wiring ====================

document.querySelectorAll('.nav-tab').forEach((tab) => {
  tab.addEventListener('click', () => switchView(tab.dataset.view));
});

document.getElementById('bridgeStatusBtn').addEventListener('click', () => {
  switchView('settings');
});

document.getElementById('syncBtn').addEventListener('click', async () => {
  await refreshState({ forceNative: true });
  showToast('Synced with Chrome windows');
});

document.getElementById('quickSnapBtn').addEventListener('click', async () => {
  const res = await send({ type: 'TAKE_SNAPSHOT', label: '' });
  if (res.ok && res.created) {
    showToast(`Snapshot saved (${pluralize(res.snapshot.windowCount, 'window')})`);
    await refreshState({ forceNative: false });
  } else {
    showToast('Nothing open to snapshot');
  }
});

document.getElementById('popoutBtn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup/popup.html?mode=full') });
  window.close();
});

document.getElementById('bridgeNoticeDismiss').addEventListener('click', () => {
  ui.bridgeNoticeDismissed = true;
  renderBridgeNotice();
});

async function copyInstallCmd() {
  try {
    await navigator.clipboard.writeText(INSTALL_CMD);
    showToast('Install command copied');
  } catch {
    showToast('Copy failed — select command manually');
  }
}

document.getElementById('copyInstallCmdBtn').addEventListener('click', copyInstallCmd);
document.getElementById('settingsCopyCmdBtn').addEventListener('click', copyInstallCmd);

async function runBridgeTest() {
  const res = await send({ type: 'TEST_NATIVE_BRIDGE' });
  if (res.ok) {
    showToast(`Native helper connected (${pluralize(res.detectedChromeWindows, 'Chrome window')} visible)`);
    await refreshState({ forceNative: true });
  } else {
    showToast(`Helper not connected: ${res.error || 'run install.sh'}`);
    await refreshState({ forceNative: false });
  }
}

document.getElementById('retestBridgeBtn').addEventListener('click', runBridgeTest);
document.getElementById('settingsTestBridgeBtn').addEventListener('click', runBridgeTest);

// Search & Filter
const searchInput = document.getElementById('searchInput');
searchInput.addEventListener('input', (e) => {
  ui.search = e.target.value;
  renderWindowsList();
});

document.getElementById('filterPills').addEventListener('click', (e) => {
  const pill = e.target.closest('.pill');
  if (!pill) return;
  ui.filter = pill.dataset.filter;
  renderFilterCounts();
  renderWindowsList();
});

document.getElementById('selectModeBtn').addEventListener('click', () => {
  ui.selectMode = !ui.selectMode;
  if (!ui.selectMode) {
    ui.selectedIds.clear();
  } else if (ui.filter === 'open') {
    // Open windows don't have relaunch checkboxes; switch to Closed view automatically
    ui.filter = 'recoverable';
  }
  renderFilterCounts();
  renderWindowsList();
});

// Recovery banner actions
document.getElementById('recoveryBanner').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === 'reapply-all-names') {
    btn.disabled = true;
    const res = await send({ type: 'REAPPLY_ALL_LOST_NAMES' });
    if (res.ok) {
      showToast(`Restored ${pluralize(res.restoredCount, 'window name')} in Chrome`);
    } else {
      showToast(res.error || 'Install macOS helper to restore native names');
    }
    await refreshState({ forceNative: true });
  } else if (action === 'relaunch-missing-named' || action === 'relaunch-missing-all') {
    btn.disabled = true;
    const onlyNamed = action === 'relaunch-missing-named';
    const res = await send({ type: 'RELAUNCH_ALL_MISSING', onlyNamed });
    if (res.ok) {
      showToast(`Relaunched ${pluralize(res.launchedCount, 'window')}`);
    } else {
      showToast(`Relaunch failed: ${res.error}`);
    }
    await refreshState({ forceNative: true });
  } else if (action === 'dismiss-recovery') {
    await send({ type: 'DISMISS_RECOVERY' });
    await refreshState({ forceNative: false });
  }
});

// Window list delegated actions
const windowListEl = document.getElementById('windowList');
let focusoutTimer = null;
let pendingBlurEdit = null;

windowListEl.addEventListener('click', async (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  const recordId = target.dataset.recordId;

  // If a rename input just blurred onto this button, flush its edit cleanly without eating this click
  if (focusoutTimer) {
    clearTimeout(focusoutTimer);
    focusoutTimer = null;
  }
  const blurEdit = pendingBlurEdit;
  pendingBlurEdit = null;
  if (blurEdit && !(action === 'start-rename' && recordId === blurEdit.recordId)) {
    const prevRec = ui.state.records.find((r) => r.id === blurEdit.recordId);
    const trimmed = (blurEdit.value || '').trim();
    if (ui.editingRecordId === blurEdit.recordId) ui.editingRecordId = null;
    if (prevRec && trimmed !== (prevRec.name || '').trim()) {
      await send({ type: 'RENAME_RECORD', recordId: blurEdit.recordId, name: trimmed });
    }
  }

  if (action === 'start-rename') {
    ui.editingRecordId = recordId;
    renderWindowsList();
  } else if (action === 'toggle-expand') {
    if (ui.expandedIds.has(recordId)) ui.expandedIds.delete(recordId);
    else ui.expandedIds.add(recordId);
    renderWindowsList();
  } else if (action === 'focus') {
    await send({ type: 'FOCUS_RECORD', recordId });
    if (!isFullMode) window.close();
  } else if (action === 'focus-tab') {
    await send({ type: 'FOCUS_RECORD', recordId, tabIndex: Number(target.dataset.tabIndex) });
    if (!isFullMode) window.close();
  } else if (action === 'open-single-tab') {
    await send({ type: 'OPEN_SINGLE_TAB', url: target.dataset.url });
    showToast('Opened tab');
  } else if (action === 'reapply-name') {
    target.disabled = true;
    const res = await send({ type: 'REAPPLY_NAME', recordId });
    if (res.ok) {
      showToast(`Restored native name "${res.record.name}"`);
    } else {
      showToast(res.error || 'Native helper unavailable');
    }
    await refreshState({ forceNative: true });
  } else if (action === 'relaunch') {
    target.disabled = true;
    const res = await send({ type: 'RELAUNCH_RECORD', recordId });
    if (res.ok) {
      showToast(res.nativeSynced ? 'Relaunched window with native name' : 'Relaunched window');
    } else {
      showToast(`Relaunch failed: ${res.error}`);
    }
    await refreshState({ forceNative: true });
  } else if (action === 'toggle-pin') {
    const res = await send({ type: 'TOGGLE_PIN_RECORD', recordId });
    if (res.ok) {
      showToast(res.pinned ? 'Window pinned to inventory' : 'Window unpinned');
      await refreshState({ forceNative: false });
    }
  } else if (action === 'delete') {
    await send({ type: 'DELETE_RECORD', recordId });
    ui.selectedIds.delete(recordId);
    showToast('Removed from inventory');
    await refreshState({ forceNative: false });
  } else if (action === 'toggle-select') {
    if (target.checked) ui.selectedIds.add(recordId);
    else ui.selectedIds.delete(recordId);
    renderBulkBar();
  }
});

windowListEl.addEventListener('keydown', (e) => {
  const input = e.target.closest('input[data-rename-input]');
  if (!input) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    if (focusoutTimer) { clearTimeout(focusoutTimer); focusoutTimer = null; }
    pendingBlurEdit = null;
    commitRename(input.dataset.renameInput, input.value);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    if (focusoutTimer) { clearTimeout(focusoutTimer); focusoutTimer = null; }
    pendingBlurEdit = null;
    ui.editingRecordId = null;
    renderWindowsList();
  }
});

windowListEl.addEventListener('focusout', (e) => {
  const input = e.target.closest('input[data-rename-input]');
  if (!input) return;
  const recordId = input.dataset.renameInput;
  const value = input.value;
  if (ui.editingRecordId !== recordId) return;

  pendingBlurEdit = { recordId, value };
  if (focusoutTimer) clearTimeout(focusoutTimer);
  focusoutTimer = setTimeout(() => {
    focusoutTimer = null;
    const edit = pendingBlurEdit;
    pendingBlurEdit = null;
    if (edit && ui.editingRecordId === edit.recordId) {
      commitRename(edit.recordId, edit.value);
    }
  }, 140);
});

// Cleanup & Bulk actions
document.getElementById('clearClosedUnnamedBtn').addEventListener('click', async () => {
  const res = await send({ type: 'CLEAR_CLOSED_UNNAMED' });
  if (res.ok) {
    showToast(`Cleaned up ${pluralize(res.removedCount, 'unnamed window')}`);
    await refreshState({ forceNative: false });
  }
});

document.getElementById('bulkCancelBtn').addEventListener('click', () => {
  ui.selectMode = false;
  ui.selectedIds.clear();
  renderFilterCounts();
  renderWindowsList();
});

document.getElementById('bulkRelaunchBtn').addEventListener('click', async () => {
  const ids = Array.from(ui.selectedIds);
  if (ids.length === 0) return;
  const btn = document.getElementById('bulkRelaunchBtn');
  btn.disabled = true;
  const res = await send({ type: 'RELAUNCH_RECORDS', recordIds: ids });
  btn.disabled = false;
  ui.selectMode = false;
  ui.selectedIds.clear();
  if (res.ok) {
    showToast(`Relaunched ${pluralize(res.launchedCount, 'window')}`);
  } else {
    showToast(`Bulk relaunch failed: ${res.error}`);
  }
  await refreshState({ forceNative: true });
});

document.getElementById('bulkDeleteBtn').addEventListener('click', async () => {
  const ids = Array.from(ui.selectedIds);
  if (ids.length === 0) return;
  const res = await send({ type: 'DELETE_RECORDS', recordIds: ids });
  ui.selectMode = false;
  ui.selectedIds.clear();
  if (res.ok) {
    showToast(`Deleted ${pluralize(res.deletedCount ?? ids.length, 'window')}`);
  }
  await refreshState({ forceNative: false });
});

// Snapshots view
document.getElementById('takeSnapshotBtn').addEventListener('click', async () => {
  const input = document.getElementById('snapshotLabelInput');
  const res = await send({ type: 'TAKE_SNAPSHOT', label: input.value });
  if (res.ok && res.created) {
    input.value = '';
    showToast(`Saved snapshot (${pluralize(res.snapshot.windowCount, 'window')})`);
    await refreshState({ forceNative: false });
  } else {
    showToast('No open windows to snapshot');
  }
});

document.getElementById('snapshotLabelInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    document.getElementById('takeSnapshotBtn').click();
  }
});

document.getElementById('snapshotList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const snapId = btn.dataset.snapId;

  if (action === 'toggle-snap') {
    if (ui.expandedSnapshotIds.has(snapId)) ui.expandedSnapshotIds.delete(snapId);
    else ui.expandedSnapshotIds.add(snapId);
    renderSnapshots();
  } else if (action === 'restore-snap-win') {
    btn.disabled = true;
    const res = await send({ type: 'RESTORE_SNAPSHOT_WINDOW', snapshotId: snapId, windowId: btn.dataset.winId });
    showToast(res.ok ? 'Window relaunched from snapshot' : `Failed: ${res.error}`);
    await refreshState({ forceNative: true });
  } else if (action === 'restore-full-snap') {
    btn.disabled = true;
    const res = await send({ type: 'RESTORE_FULL_SNAPSHOT', snapshotId: snapId });
    showToast(res.ok ? `Relaunched ${pluralize(res.launchedCount, 'window')}` : `Failed: ${res.error}`);
    await refreshState({ forceNative: true });
  } else if (action === 'delete-snap') {
    await send({ type: 'DELETE_SNAPSHOT', snapshotId: snapId });
    showToast('Snapshot deleted');
    await refreshState({ forceNative: false });
  }
});

// Settings view
document.querySelectorAll('input[name="recoveryMode"]').forEach((radio) => {
  radio.addEventListener('change', async (e) => {
    const mode = e.target.value;
    const res = await send({ type: 'UPDATE_SETTINGS', patch: { recoveryMode: mode } });
    if (res.ok) {
      showToast(
        mode === RECOVERY_MODES.AUTO_RENAME
          ? 'Auto re-apply lost names enabled'
          : 'Recovery banner mode enabled'
      );
      await refreshState({ forceNative: false });
    }
  });
});

document.getElementById('trackingScopeSelect').addEventListener('change', async (e) => {
  await send({ type: 'UPDATE_SETTINGS', patch: { trackingScope: e.target.value } });
  showToast('Tracking scope updated');
  await refreshState({ forceNative: false });
});

document.getElementById('pruneDaysSelect').addEventListener('change', async (e) => {
  await send({ type: 'UPDATE_SETTINGS', patch: { autoPruneUnnamedDays: Number(e.target.value) } });
  showToast('Auto-prune setting updated');
});

document.getElementById('restoreBoundsToggle').addEventListener('change', async (e) => {
  await send({ type: 'UPDATE_SETTINGS', patch: { restoreWindowBounds: e.target.checked } });
  showToast('Window bounds preference saved');
});

document.getElementById('exportJsonBtn').addEventListener('click', async () => {
  const res = await send({ type: 'EXPORT_DATA' });
  if (!res.ok) {
    showToast('Export failed');
    return;
  }
  const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateTag = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `windowkeeper-backup-${dateTag}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Exported JSON backup');
});

document.getElementById('importJsonBtn').addEventListener('click', () => {
  document.getElementById('importFileInput').click();
});

document.getElementById('importFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const bundle = JSON.parse(text);
    const res = await send({ type: 'IMPORT_DATA', bundle });
    if (res.ok) {
      showToast(`Imported ${pluralize(res.importedRecords, 'window record')}`);
      await refreshState({ forceNative: false });
    } else {
      showToast(`Import failed: ${res.error}`);
    }
  } catch (err) {
    showToast(`Invalid JSON file: ${err.message}`);
  }
});

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (e.key === '/' && !typing && ui.view === 'windows') {
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  } else if (e.key === 'Escape' && document.activeElement === searchInput && ui.search) {
    ui.search = '';
    searchInput.value = '';
    renderWindowsList();
  }
});

// Live storage updates (keeps Full Dashboard tab continuously in sync)
if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (ui.editingRecordId) return; // Never interrupt active inline rename
    let dirty = false;
    if (changes[STORAGE_KEYS.RECORDS]?.newValue) {
      ui.state.records = changes[STORAGE_KEYS.RECORDS].newValue;
      dirty = true;
    }
    if (changes[STORAGE_KEYS.SNAPSHOTS]?.newValue) {
      ui.state.snapshots = changes[STORAGE_KEYS.SNAPSHOTS].newValue;
      dirty = true;
    }
    if (changes[STORAGE_KEYS.SETTINGS]?.newValue) {
      ui.state.settings = { ...DEFAULT_SETTINGS, ...changes[STORAGE_KEYS.SETTINGS].newValue };
      dirty = true;
    }
    if (changes[STORAGE_KEYS.META]?.newValue) {
      ui.state.meta = changes[STORAGE_KEYS.META].newValue;
      dirty = true;
    }
    if (dirty) renderAll();
  });
}

// Boot
refreshState({ forceNative: true });
