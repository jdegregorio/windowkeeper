import { NATIVE_HOST_NAME } from '../shared/constants.js';

function sendNative(payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (response) => {
        const err = chrome.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message || 'Native host unavailable', disconnected: true });
          return;
        }
        if (!response || typeof response !== 'object') {
          resolve({ ok: false, error: 'Empty response from native host', disconnected: true });
          return;
        }
        resolve(response);
      });
    } catch (e) {
      resolve({ ok: false, error: String(e), disconnected: true });
    }
  });
}

export async function pingNativeHost() {
  return sendNative({ action: 'ping' });
}

export async function listNativeWindows() {
  return sendNative({ action: 'listWindows' });
}

export async function setNativeWindowName({
  windowId,
  name,
  fallbackUrls = [],
  fallbackActiveUrl = '',
  fallbackTabCount = 0,
}) {
  return sendNative({
    action: 'setWindowName',
    windowId: String(windowId),
    name: name == null ? '' : String(name),
    fallbackUrls,
    fallbackActiveUrl,
    fallbackTabCount,
  });
}

export async function setMultipleNativeWindowNames(updates) {
  if (!Array.isArray(updates) || updates.length === 0) {
    return { ok: true, results: [] };
  }
  return sendNative({
    action: 'setMultipleWindowNames',
    updates: updates.map((u) => ({
      windowId: String(u.windowId),
      name: u.name == null ? '' : String(u.name),
      fallbackUrls: u.fallbackUrls || [],
      fallbackActiveUrl: u.fallbackActiveUrl || '',
      fallbackTabCount: u.fallbackTabCount || 0,
    })),
  });
}
