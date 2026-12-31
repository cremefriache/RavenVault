#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: bash dist/install.sh /path/to/SillyTavern [--user default-user]" >&2
  exit 1
fi

ST_DIR="$1"
shift
USER_HANDLE="default-user"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --user)
      USER_HANDLE="${2:-}"
      if [ -z "$USER_HANDLE" ]; then
        echo "Error: --user requires a non-empty SillyTavern user handle." >&2
        exit 1
      fi
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ ! -f "$ST_DIR/server.js" ]; then
  echo "Error: '$ST_DIR' does not look like a SillyTavern root directory (missing server.js)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DST="$ST_DIR/plugins/ravenvault"
EXT_DST="$ST_DIR/data/$USER_HANDLE/extensions/ravenvault"
LEGACY_PLUGIN_DIR="$ST_DIR/plugins/st-vault-rag"
LEGACY_EXT_DIR="$ST_DIR/data/$USER_HANDLE/extensions/st-vault-rag"

mkdir -p "$ST_DIR/plugins" "$ST_DIR/data/$USER_HANDLE/extensions"
rm -rf "$PLUGIN_DST" "$EXT_DST"
cp -R "$SCRIPT_DIR/server-plugin" "$PLUGIN_DST"
cp -R "$SCRIPT_DIR/ui-extension" "$EXT_DST"

echo "Installed RavenVault:"
echo "  Server Plugin -> $PLUGIN_DST"
echo "  UI Extension  -> $EXT_DST"

if [ -e "$LEGACY_PLUGIN_DIR" ] || [ -e "$LEGACY_EXT_DIR" ]; then
  echo ""
  echo "WARNING: Legacy st-vault-rag installation detected! Remove old folders to avoid duplicate lore injection:"
  if [ -e "$LEGACY_PLUGIN_DIR" ]; then
    echo "  rm -rf \"$LEGACY_PLUGIN_DIR\""
  fi
  if [ -e "$LEGACY_EXT_DIR" ]; then
    echo "  rm -rf \"$LEGACY_EXT_DIR\""
  fi
fi

echo ""
echo "Next step: Ensure 'enableServerPlugins: true' is set in $ST_DIR/config.yaml, then restart SillyTavern!"
