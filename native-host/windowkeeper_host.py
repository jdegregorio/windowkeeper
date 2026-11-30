#!/usr/bin/python3
"""
WindowKeeper Native Messaging Host for macOS.

Bridges the WindowKeeper Chrome Extension with Google Chrome's native macOS
AppleScript/JXA `given name` property (Window -> Name Window...).
"""

import json
import struct
import subprocess
import sys

HOST_VERSION = "1.0.1"
OSASCRIPT_BIN = "/usr/bin/osascript"
# Chrome Native Messaging enforces a 1 MB limit on host -> extension payloads
MAX_RESPONSE_BYTES = 850_000

JXA_SCRIPT = r"""
function normalizeUrl(u) {
  if (!u || typeof u !== "string") return "";
  return u.trim().slice(0, 512);
}

function safeReadWindow(w) {
  try {
    var id = String(w.id());
    var givenName = "";
    try { givenName = String(w.givenName() || ""); } catch (e) {}
    var mode = "normal";
    try { mode = String(w.mode() || "normal"); } catch (e) {}
    var activeTabIndex = 0;
    try { activeTabIndex = Math.max(0, (Number(w.activeTabIndex()) || 1) - 1); } catch (e) {}
    var urls = [];
    try {
      var rawUrls = w.tabs.url();
      if (Array.isArray(rawUrls)) {
        urls = rawUrls.map(normalizeUrl);
      }
    } catch (e) {
      urls = [];
    }
    var activeUrl = (activeTabIndex >= 0 && activeTabIndex < urls.length) ? urls[activeTabIndex] : "";
    return {
      ref: w,
      info: {
        id: id,
        givenName: givenName,
        mode: mode,
        tabCount: urls.length,
        activeTabIndex: activeTabIndex,
        activeUrl: activeUrl,
        urls: urls
      }
    };
  } catch (e) {
    return null;
  }
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) {
    if (normalizeUrl(a[i]) !== normalizeUrl(b[i])) return false;
  }
  return true;
}

function findWindowMatch(entries, req) {
  var wantedId = req.windowId != null ? String(req.windowId) : null;
  if (wantedId) {
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].info.id === wantedId) {
        return { entry: entries[i], matchedBy: "id" };
      }
    }
  }

  // Fallback 1: exact URL sequence match (unique only, multi-profile safe)
  if (Array.isArray(req.fallbackUrls) && req.fallbackUrls.length > 0) {
    var exactMatches = [];
    for (var j = 0; j < entries.length; j++) {
      if (arraysEqual(entries[j].info.urls, req.fallbackUrls)) {
        exactMatches.push(entries[j]);
      }
    }
    if (exactMatches.length === 1) {
      return { entry: exactMatches[0], matchedBy: "urls" };
    }
  }

  // Fallback 2: active URL + tab count match (unique only)
  if (req.fallbackActiveUrl && typeof req.fallbackTabCount === "number") {
    var fpMatches = [];
    var targetActive = normalizeUrl(req.fallbackActiveUrl);
    for (var k = 0; k < entries.length; k++) {
      var info = entries[k].info;
      if (info.tabCount === req.fallbackTabCount && info.activeUrl === targetActive) {
        fpMatches.push(entries[k]);
      }
    }
    if (fpMatches.length === 1) {
      return { entry: fpMatches[0], matchedBy: "active_url_count" };
    }
  }

  return null;
}

function run(argv) {
  var payload = JSON.parse(argv[0]);
  var action = payload.action;
  var app = Application("Google Chrome");
  var isRunning = app.running();

  if (action === "ping") {
    return JSON.stringify({
      ok: true,
      chromeRunning: isRunning
    });
  }

  if (!isRunning) {
    return JSON.stringify({
      ok: true,
      chromeRunning: false,
      windows: [],
      results: []
    });
  }

  var rawWindows = [];
  try {
    rawWindows = app.windows();
  } catch (e) {
    return JSON.stringify({ ok: false, error: "Failed to read Chrome windows: " + String(e) });
  }

  var entries = [];
  for (var i = 0; i < rawWindows.length; i++) {
    var item = safeReadWindow(rawWindows[i]);
    if (item) entries.push(item);
  }

  if (action === "listWindows") {
    return JSON.stringify({
      ok: true,
      chromeRunning: true,
      windows: entries.map(function (e) { return e.info; })
    });
  }

  if (action === "setWindowName") {
    var match = findWindowMatch(entries, payload);
    if (!match) {
      return JSON.stringify({
        ok: false,
        error: "Target Chrome window not found",
        windowId: payload.windowId != null ? String(payload.windowId) : null
      });
    }
    var desiredName = payload.name == null ? "" : String(payload.name);
    match.entry.ref.givenName = desiredName;
    var verified = "";
    try { verified = String(match.entry.ref.givenName() || ""); } catch (e) {}
    return JSON.stringify({
      ok: true,
      matchedBy: match.matchedBy,
      windowId: match.entry.info.id,
      verifiedName: verified
    });
  }

  if (action === "setMultipleWindowNames") {
    var updates = Array.isArray(payload.updates) ? payload.updates : [];
    var results = [];
    for (var u = 0; u < updates.length; u++) {
      var req = updates[u];
      var m = findWindowMatch(entries, req);
      if (!m) {
        results.push({
          ok: false,
          windowId: req.windowId != null ? String(req.windowId) : null,
          error: "Target Chrome window not found"
        });
        continue;
      }
      try {
        var newName = req.name == null ? "" : String(req.name);
        m.entry.ref.givenName = newName;
        var verifiedName = "";
        try { verifiedName = String(m.entry.ref.givenName() || ""); } catch (e) {}
        results.push({
          ok: true,
          matchedBy: m.matchedBy,
          windowId: m.entry.info.id,
          verifiedName: verifiedName
        });
      } catch (err) {
        results.push({
          ok: false,
          windowId: m.entry.info.id,
          error: String(err)
        });
      }
    }
    return JSON.stringify({ ok: true, results: results });
  }

  return JSON.stringify({ ok: false, error: "Unknown action: " + String(action) });
}
"""


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0:
        return {}
    data = sys.stdin.buffer.read(msg_len)
    if len(data) < msg_len:
        return None
    return json.loads(data.decode("utf-8"))


def send_message(obj):
    encoded = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    # Guard against Chrome's strict 1 MB Native Messaging limit when hundreds of tabs are open
    if len(encoded) > MAX_RESPONSE_BYTES and isinstance(obj, dict) and isinstance(obj.get("windows"), list):
        compact = dict(obj)
        compact["windows"] = [
            {k: v for k, v in w.items() if k != "urls"}
            for w in obj["windows"]
        ]
        compact["urlsTrimmedForSize"] = True
        encoded = json.dumps(compact, ensure_ascii=False).encode("utf-8")

    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_request(message):
    if not isinstance(message, dict) or not message.get("action"):
        return {"ok": False, "error": "Missing action"}

    try:
        proc = subprocess.run(
            [OSASCRIPT_BIN, "-l", "JavaScript", "-", json.dumps(message, ensure_ascii=False)],
            input=JXA_SCRIPT,
            text=True,
            capture_output=True,
            timeout=15,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Timed out communicating with Google Chrome"}
    except Exception as exc:
        return {"ok": False, "error": f"Failed to invoke osascript: {exc}"}

    if proc.returncode != 0:
        stderr = (proc.stderr or "").strip()
        return {
            "ok": False,
            "error": stderr or f"osascript exited with code {proc.returncode}",
        }

    stdout = (proc.stdout or "").strip()
    try:
        parsed = json.loads(stdout)
    except Exception as exc:
        return {
            "ok": False,
            "error": f"Invalid JSON from osascript: {exc}",
            "raw": stdout[:300],
        }

    if isinstance(parsed, dict):
        parsed.setdefault("hostVersion", HOST_VERSION)
    return parsed


def main():
    while True:
        try:
            message = read_message()
        except Exception as exc:
            send_message({"ok": False, "error": f"Malformed input: {exc}"})
            break
        if message is None:
            break
        response = handle_request(message)
        send_message(response)


if __name__ == "__main__":
    main()
