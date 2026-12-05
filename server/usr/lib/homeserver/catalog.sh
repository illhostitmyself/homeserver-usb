#!/bin/bash
# The app catalog: the apps' configs and setup, published as signed releases in the repo.
#   catalog.sh fetch DIR    download the newest release, check its signature, unpack it into DIR
#   catalog.sh status       JSON for the Cockpit page: {"installed": N, "latest": N or null}
#   catalog.sh update       install the newest release on this server (run as root; stdin may give the
#                           owner's password, so the apps' logins and links are applied again too)
#   catalog.sh apps         add and remove apps (run as root; stdin: password, then the apps wanted)
#   catalog.sh look         change the dashboard's title, theme, color and picture (run as root; JSON on stdin)
#   catalog.sh remote status|logout   Tailscale: JSON {"state", "login", "name", "ips"} or disconnect (as root)
#   catalog.sh alerts status|set|test  Alertmanager's Discord webhook: JSON {"installed", "discord"}, save the
#                           URL on stdin (empty stops sending) or send a test message (as root)
# The release is catalog.tar.gz + catalog.tar.gz.sig on the repo's "catalog" release (also together in
# catalog.bundle.tar, so a cached download can't pair one release's file with another's), signed with a
# key that never leaves the maintainer's machine. /etc/homeserver/catalog-url (or homeserver.catalog=
# on the kernel command line) points somewhere else, for testing.
set -uo pipefail
signers=${HOMESERVER_CATALOG_SIGNERS:-/usr/share/homeserver/catalog-signers}
installed=/var/lib/homeserver/catalog
url=https://github.com/illhostitmyself/homeserver-usb/releases/download/catalog
[[ -f /etc/homeserver/catalog-url ]] && url=$(< /etc/homeserver/catalog-url)
for arg in $(< /proc/cmdline); do [[ $arg == homeserver.catalog=* ]] && url=${arg#*=}; done

version() { python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$1/catalog.json" 2>/dev/null; }

fetch() {
  local dir=$1 tmp
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' RETURN
  if curl -fsSL --retry 2 --max-time 120 -o "$tmp/bundle.tar" "$url/catalog.bundle.tar" 2>/dev/null; then
    tar -xf "$tmp/bundle.tar" -C "$tmp" catalog.tar.gz catalog.tar.gz.sig ||
      { echo "Couldn't unpack the app catalog" >&2; return 1; }
  else
    curl -fsSL --retry 2 --max-time 120 -o "$tmp/catalog.tar.gz" "$url/catalog.tar.gz" &&
      curl -fsSL --retry 2 --max-time 30 -o "$tmp/catalog.tar.gz.sig" "$url/catalog.tar.gz.sig" ||
      { echo "Couldn't download the app catalog" >&2; return 1; }
  fi
  ssh-keygen -q -Y verify -f "$signers" -I homeserver-catalog -n homeserver-catalog \
    -s "$tmp/catalog.tar.gz.sig" < "$tmp/catalog.tar.gz" >/dev/null ||
    { echo "The app catalog's signature doesn't match; not using it" >&2; return 1; }
  rm -rf "$dir" && mkdir -p "$dir" && tar -xzf "$tmp/catalog.tar.gz" -C "$dir" ||
    { echo "Couldn't unpack the app catalog" >&2; return 1; }
  [[ -n $(version "$dir") ]] || { echo "The app catalog has no version" >&2; return 1; }
}

# One app change at a time: an update and adding apps both restart them.
lock() {
  exec 9>/run/homeserver-catalog.lock
  flock -n 9 || { echo "The apps are already being changed. Try again when that's done." >&2; exit 1; }
}

case ${1:-} in
  fetch)
    [[ -n ${2:-} ]] || { echo "usage: catalog.sh fetch DIR" >&2; exit 2; }
    fetch "$2"
    ;;
  status)
    tmp=$(mktemp -d)
    latest=null
    fetch "$tmp/c" 2>/dev/null && latest=$(version "$tmp/c")
    rm -rf "$tmp"
    printf '{"installed": %s, "latest": %s}\n' "$(version "$installed" || echo null)" "$latest"
    ;;
  update)
    lock
    new=$installed.new old=$installed.old
    fetch "$new" || exit 1
    have=$(version "$installed") got=$(version "$new")
    if [[ -n $have ]] && (( got <= have )); then
      echo "Already up to date (catalog $have)"
      rm -rf "$new"
      exit 0
    fi
    echo "Updating the apps from catalog ${have:-none} to $got..."
    IFS= read -r -t 1 password || true
    if [[ -n ${password:-} && ! -f /etc/homeserver/password-generated ]]; then
      trap 'rm -f /etc/homeserver/password' EXIT
      install -m 600 /dev/null /etc/homeserver/password
      printf '%s' "$password" > /etc/homeserver/password
    fi
    rm -rf "$old"
    [[ -d $installed ]] && mv "$installed" "$old"
    mv "$new" "$installed"
    if "$installed/update.sh"; then
      rm -rf "$old"
      echo "Done: catalog $got"
    else
      echo "The update failed; going back to catalog $have" >&2
      rm -rf "$installed"
      [[ -d $old ]] && mv "$old" "$installed" && "$installed/update.sh"
      exit 1
    fi
    ;;
  apps)
    lock
    [[ -x $installed/apps.sh ]] ||
      { echo "This app catalog can't add or remove apps. Update the apps first." >&2; exit 1; }
    "$installed/apps.sh"
    ;;
  look)
    lock
    grep -q '"look"' "$installed/setup.py" 2>/dev/null ||
      { echo "This app catalog can't change the dashboard. Update the apps first." >&2; exit 1; }
    python3 "$installed/setup.py" --root / look || exit 1
    # Homepage only reads a new picture and its settings when it starts.
    docker restart homeserver-homepage-1 >/dev/null 2>&1 || true
    ;;
  remote)
    ts=homeserver-tailscale-1
    case ${2:-} in
      status)
        docker exec "$ts" tailscale status --json 2>/dev/null | python3 -c '
import json, sys
d = json.load(sys.stdin)
me = d.get("Self") or {}
print(json.dumps({"state": d.get("BackendState"), "login": d.get("AuthURL") or "",
                  "name": (me.get("DNSName") or "").rstrip("."), "ips": me.get("TailscaleIPs") or []}))' 2>/dev/null ||
          echo '{"state": "off"}'
        ;;
      logout)
        # Logging out ends tailscale up; the restart starts a new login.
        docker exec "$ts" tailscale logout && docker restart "$ts" >/dev/null
        ;;
      *) echo "usage: catalog.sh remote status|logout" >&2; exit 2 ;;
    esac
    ;;
  alerts)
    webhook=/srv/appdata/alertmanager/config/discord_webhook
    case ${2:-} in
      status)
        installed=false discord=false
        grep -q '^APPS=.*\balertmanager\b' /etc/homeserver/homeserver.env 2>/dev/null && installed=true
        [[ -s $webhook ]] && discord=true
        printf '{"installed": %s, "discord": %s}\n' "$installed" "$discord"
        ;;
      set)
        lock
        grep -q '"alerts"' "$installed/setup.py" 2>/dev/null ||
          { echo "This app catalog can't send alerts. Update the apps first." >&2; exit 1; }
        python3 "$installed/setup.py" --root / alerts
        ;;
      test)
        [[ -s $webhook ]] || { echo "No Discord webhook saved yet" >&2; exit 1; }
        # The URL goes to curl on stdin, not on its command line: it's a password.
        printf 'url = "%s"\n' "$(< "$webhook")" | curl -fs --max-time 30 -K - -H 'Content-Type: application/json' \
          -d "{\"content\": \"Test message from Home Server $(hostname). Alerts about this server will show up here.\"}" \
          >/dev/null 2>&1 || { echo "Discord didn't take the message. Check the webhook link." >&2; exit 1; }
        echo "Sent. Check the Discord channel."
        ;;
      *) echo "usage: catalog.sh alerts status|set|test" >&2; exit 2 ;;
    esac
    ;;
  *)
    sed -n '2,11p' "$0" >&2
    exit 2
    ;;
esac
