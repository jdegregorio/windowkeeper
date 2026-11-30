import assert from 'node:assert/strict';
import test from 'node:test';
import { RECOVERY_MODES, TRACKING_SCOPES } from '../extension/shared/constants.js';
import {
  computeTabSimilarity,
  matchNativeWindow,
  reconcileInventory,
} from '../extension/shared/matcher.js';

function makeTab(url, overrides = {}) {
  return {
    url,
    title: overrides.title || url,
    pinned: Boolean(overrides.pinned),
    active: Boolean(overrides.active),
    index: overrides.index ?? 0,
    groupKey: overrides.groupKey ?? null,
    favIconUrl: '',
  };
}

function makeLiveWin(id, urls, overrides = {}) {
  return {
    liveWindowId: id,
    focused: Boolean(overrides.focused),
    state: overrides.state || 'normal',
    bounds: overrides.bounds || { left: 100, top: 100, width: 1200, height: 800 },
    activeTabIndex: overrides.activeTabIndex ?? 0,
    tabs: urls.map((u, idx) => makeTab(u, { index: idx, active: idx === (overrides.activeTabIndex ?? 0) })),
    tabGroups: overrides.tabGroups || [],
  };
}

test('matchNativeWindow isolates across multiple Chrome profiles by SessionID', () => {
  const chromeWin = {
    id: 5001,
    incognito: false,
    tabs: [
      { url: 'https://github.com/org/repo', active: true },
      { url: 'https://mail.google.com/', active: false },
    ],
  };
  const nativeWindows = [
    { id: '9001', mode: 'normal', givenName: 'Other Profile', tabCount: 2, activeUrl: 'https://github.com/org/repo', urls: ['https://github.com/org/repo', 'https://mail.google.com/'] },
    { id: '5001', mode: 'normal', givenName: 'My Profile Work', tabCount: 2, activeUrl: 'https://github.com/org/repo', urls: ['https://github.com/org/repo', 'https://mail.google.com/'] },
  ];

  const matched = matchNativeWindow(chromeWin, nativeWindows);
  assert.equal(matched?.givenName, 'My Profile Work');
});

test('matchNativeWindow does not guess ambiguously across profiles when ID is missing', () => {
  const chromeWin = {
    id: 7777,
    incognito: false,
    tabs: [{ url: 'https://news.ycombinator.com/', active: true }],
  };
  const nativeWindows = [
    { id: '1', mode: 'normal', givenName: 'Profile A', tabCount: 1, activeUrl: 'https://news.ycombinator.com/', urls: ['https://news.ycombinator.com/'] },
    { id: '2', mode: 'normal', givenName: 'Profile B', tabCount: 1, activeUrl: 'https://news.ycombinator.com/', urls: ['https://news.ycombinator.com/'] },
  ];

  const matched = matchNativeWindow(chromeWin, nativeWindows);
  assert.equal(matched, null);
});

test('computeTabSimilarity handles redirects & minor edits without merging distinct 1-tab windows', () => {
  const winA = [
    makeTab('https://github.com/foo/bar#readme'),
    makeTab('https://linear.app/team/issue/123'),
    makeTab('https://docs.google.com/document/d/abc'),
  ];
  const winARestored = [
    makeTab('https://github.com/foo/bar'),
    makeTab('https://linear.app/team/issue/123'),
    makeTab('https://docs.google.com/document/d/abc'),
    makeTab('https://calendar.google.com/'),
  ];

  const score = computeTabSimilarity(winA, winARestored);
  assert.ok(score >= 0.7, `Expected high similarity, got ${score}`);

  const oneTabA = [makeTab('https://example.com/a')];
  const oneTabB = [makeTab('https://example.com/b')];
  assert.equal(computeTabSimilarity(oneTabA, oneTabB), 0);
  assert.equal(computeTabSimilarity(oneTabA, [makeTab('https://example.com/a#section')]), 1.0);
});

test('reconcileInventory detects lost native names after crash in banner mode (default)', () => {
  const existing = [
    {
      id: 'rec_1',
      name: 'Frontend Work',
      lastSyncedNativeName: 'Frontend Work',
      status: 'open',
      nameLost: false,
      pinned: false,
      liveWindowId: 101,
      tabs: [
        makeTab('https://github.com/acme/web'),
        makeTab('https://localhost:3000/dashboard'),
        makeTab('https://developer.chrome.com/docs'),
      ],
      tabGroups: [{ key: 'g_1', title: 'Docs', color: 'blue', collapsed: false }],
      lastSeenAt: 1000,
    },
    {
      id: 'rec_2',
      name: 'Taxes 2026',
      lastSyncedNativeName: 'Taxes 2026',
      status: 'open',
      nameLost: false,
      pinned: true,
      liveWindowId: 102,
      tabs: [
        makeTab('https://irs.gov/'),
        makeTab('https://turbotax.intuit.com/'),
      ],
      tabGroups: [],
      lastSeenAt: 1000,
    },
  ];

  // After crash, Chrome only reopened Frontend Work under a new ID (201) with empty givenName!
  const liveWindows = [
    makeLiveWin(201, [
      'https://github.com/acme/web',
      'https://localhost:3000/dashboard',
      'https://developer.chrome.com/docs',
    ]),
  ];
  const nativeMap = new Map([[201, { id: '201', givenName: '' }]]);

  const { records, autoRenameQueue } = reconcileInventory({
    liveWindows,
    existingRecords: existing,
    nativeMap,
    browserRestarted: true,
    lastHeartbeatAt: 1000,
    settings: { recoveryMode: RECOVERY_MODES.BANNER, trackingScope: TRACKING_SCOPES.ALL },
    now: 5000,
  });

  const frontend = records.find((r) => r.id === 'rec_1');
  const taxes = records.find((r) => r.id === 'rec_2');

  assert.equal(frontend.status, 'name_lost');
  assert.equal(frontend.name, 'Frontend Work');
  assert.equal(frontend.liveWindowId, 201);
  assert.equal(autoRenameQueue.length, 0);

  assert.equal(taxes.status, 'missing');
  assert.equal(taxes.liveWindowId, null);
  assert.equal(taxes.tabs.length, 2);
});

test('reconcileInventory queues silent auto-rename when recoveryMode is auto_rename', () => {
  const existing = [
    {
      id: 'rec_1',
      name: 'Research',
      lastSyncedNativeName: 'Research',
      status: 'closed',
      nameLost: false,
      pinned: false,
      liveWindowId: null,
      tabs: [
        makeTab('https://arxiv.org/abs/2501.00001'),
        makeTab('https://scholar.google.com/'),
      ],
      tabGroups: [],
      lastSeenAt: 1000,
      closedAt: 1500,
    },
  ];

  // User presses Cmd+Shift+T — window returns under ID 305 without its native name
  const liveWindows = [
    makeLiveWin(305, ['https://arxiv.org/abs/2501.00001', 'https://scholar.google.com/']),
  ];
  const nativeMap = new Map([[305, { id: '305', givenName: '' }]]);

  const { records, autoRenameQueue } = reconcileInventory({
    liveWindows,
    existingRecords: existing,
    nativeMap,
    browserRestarted: false,
    settings: { recoveryMode: RECOVERY_MODES.AUTO_RENAME, trackingScope: TRACKING_SCOPES.ALL },
    now: 9000,
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].name, 'Research');
  assert.equal(autoRenameQueue.length, 1);
  assert.equal(autoRenameQueue[0].windowId, 305);
  assert.equal(autoRenameQueue[0].name, 'Research');
});

test('reconcileInventory promotes Cmd+Q shutdown-burst closed windows to missing on restart', () => {
  const existing = [
    {
      id: 'rec_q',
      name: 'Infra Ops',
      lastSyncedNativeName: 'Infra Ops',
      status: 'closed',
      liveWindowId: null,
      tabs: [makeTab('https://grafana.internal/'), makeTab('https://github.com/ops')],
      tabGroups: [],
      lastSeenAt: 9900,
      closedAt: 9950,
    },
  ];

  const { records } = reconcileInventory({
    liveWindows: [],
    existingRecords: existing,
    nativeMap: new Map(),
    browserRestarted: true,
    lastHeartbeatAt: 10000,
    settings: { recoveryMode: RECOVERY_MODES.BANNER },
    now: 25000,
  });

  assert.equal(records[0].status, 'missing');
});

test('reconcileInventory picks up native Chrome Window -> Name Window renames', () => {
  const existing = [
    {
      id: 'rec_a',
      name: '',
      lastSyncedNativeName: '',
      status: 'open',
      liveWindowId: 42,
      tabs: [makeTab('https://stripe.com/docs'), makeTab('https://vercel.com/')],
      tabGroups: [],
      lastSeenAt: 1000,
    },
  ];

  const liveWindows = [makeLiveWin(42, ['https://stripe.com/docs', 'https://vercel.com/'])];
  const nativeMap = new Map([[42, { id: '42', givenName: 'Billing Launch' }]]);

  const { records } = reconcileInventory({
    liveWindows,
    existingRecords: existing,
    nativeMap,
    browserRestarted: false,
    now: 2000,
  });

  assert.equal(records[0].name, 'Billing Launch');
  assert.equal(records[0].lastSyncedNativeName, 'Billing Launch');
  assert.equal(records[0].status, 'open');
});

test('reconcileInventory keeps brand-new open windows status=open on their very first sync (Pass 3/4 regression)', () => {
  const liveWindows = [
    makeLiveWin(501, ['https://stripe.com/', 'https://github.com/']),
    makeLiveWin(502, ['chrome://newtab/']),
  ];
  const nativeMap = new Map([
    [501, { id: '501', givenName: 'Fresh Window' }],
    [502, { id: '502', givenName: '' }],
  ]);

  const { records } = reconcileInventory({
    liveWindows,
    existingRecords: [],
    nativeMap,
    browserRestarted: false,
    now: 1000,
  });

  assert.equal(records.length, 2);
  const w1 = records.find((r) => r.liveWindowId === 501);
  const w2 = records.find((r) => r.liveWindowId === 502);
  assert.equal(w1.status, 'open');
  assert.equal(w1.name, 'Fresh Window');
  assert.equal(w2.status, 'open');
  assert.equal(w2.name, '');
});

test('reconcileInventory Pass 1B re-links an initially blank window when its restored tabs finish loading', () => {
  const existing = [
    {
      id: 'saved_work',
      name: 'Client Proposal',
      lastSyncedNativeName: 'Client Proposal',
      status: 'missing',
      liveWindowId: null,
      tabs: [
        makeTab('https://docs.google.com/document/d/proposal'),
        makeTab('https://figma.com/file/proposal-deck'),
      ],
      tabGroups: [],
      lastSeenAt: 1000,
      closedAt: 1000,
    },
    {
      id: 'placeholder_blank',
      name: '',
      lastSyncedNativeName: '',
      status: 'open',
      liveWindowId: 777,
      tabs: [makeTab('chrome://newtab/')],
      tabGroups: [],
      createdAt: 2000,
      lastSeenAt: 2000,
    },
  ];

  // 400ms later, window 777 finishes loading the restored tabs from Client Proposal
  const liveWindows = [
    makeLiveWin(777, [
      'https://docs.google.com/document/d/proposal',
      'https://figma.com/file/proposal-deck',
    ]),
  ];
  const nativeMap = new Map([[777, { id: '777', givenName: '' }]]);

  const { records } = reconcileInventory({
    liveWindows,
    existingRecords: existing,
    nativeMap,
    browserRestarted: false,
    now: 2400,
  });

  assert.equal(records.length, 1, 'Transient blank placeholder should be discarded');
  assert.equal(records[0].id, 'saved_work');
  assert.equal(records[0].status, 'name_lost');
  assert.equal(records[0].liveWindowId, 777);
});

