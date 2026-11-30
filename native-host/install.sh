#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOST_SCRIPT="$SCRIPT_DIR/windowkeeper_host.py"
HOST_NAME="com.windowkeeper.host"
EXTENSION_ID="mplhohaeppgodnbgehkfnfioddbcingd"
TARGET_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MANIFEST_PATH="$TARGET_DIR/$HOST_NAME.json"

chmod +x "$HOST_SCRIPT"
mkdir -p "$TARGET_DIR"

/usr/bin/python3 - "$HOST_NAME" "$HOST_SCRIPT" "$EXTENSION_ID" "$MANIFEST_PATH" "$@" <<'PY'
import json, sys

host_name, host_script, ext_id, manifest_path = sys.argv[1:5]
extra_args = sys.argv[5:]

origins = [f"chrome-extension://{ext_id}/"]
i = 0
while i < len(extra_args):
    if extra_args[i] == "--extra-id" and i + 1 < len(extra_args):
        extra = extra_args[i + 1].strip()
        if extra:
            origin = f"chrome-extension://{extra}/"
            if origin not in origins:
                origins.append(origin)
        i += 2
    else:
        i += 1

manifest = {
    "name": host_name,
    "description": "WindowKeeper macOS native Chrome window naming bridge",
    "path": host_script,
    "type": "stdio",
    "allowed_origins": origins,
}

with open(manifest_path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")

print(f"Installed native messaging manifest: {manifest_path}")
print(f"Host executable: {host_script}")
print(f"Allowed origins: {', '.join(origins)}")
PY

# Run quick self-test using Chrome's exact 4-byte length-prefixed native messaging framing
/usr/bin/python3 - "$HOST_SCRIPT" <<'PY'
import json, struct, subprocess, sys

host_script = sys.argv[1]
payload = json.dumps({"action": "ping"}).encode("utf-8")
framed = struct.pack("<I", len(payload)) + payload
proc = subprocess.run([host_script], input=framed, capture_output=True, timeout=15)
if proc.returncode != 0:
    print("Self-test FAILED:", proc.stderr.decode("utf-8", errors="replace"), file=sys.stderr)
    sys.exit(1)
raw_len = proc.stdout[:4]
msg_len = struct.unpack("<I", raw_len)[0]
resp = json.loads(proc.stdout[4:4 + msg_len].decode("utf-8"))
if not resp.get("ok"):
    print("Self-test returned error:", resp, file=sys.stderr)
    sys.exit(1)
print("Self-test OK:", json.dumps(resp))
PY
