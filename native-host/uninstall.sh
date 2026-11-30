#!/bin/bash
set -euo pipefail

MANIFEST_PATH="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.windowkeeper.host.json"

if [ -f "$MANIFEST_PATH" ]; then
  rm -f "$MANIFEST_PATH"
  echo "Removed $MANIFEST_PATH"
else
  echo "Manifest not found at $MANIFEST_PATH (already uninstalled)."
fi
