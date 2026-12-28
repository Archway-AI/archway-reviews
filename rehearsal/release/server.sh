#!/bin/bash
# Runs on aai-growth-prd-01 as root. Release of Reviews 49be6e7 over 88c457d, with the database files 0047 to 0068.
# The new Studio is tried before Reviews stops. The database step and the trial of the new API need the stop.
# server.sh prepare < source.tar | switch | back | status
set -euo pipefail
AWAY=no; exec 8>&1 # AWAY=yes while Reviews is stopped or unproven. Every end of the script then goes back, see ended().
OPT=${OPT:-/opt}; ETC=${ETC:-/etc/reviews}; BACKUPS=${BACKUPS:-/var/backups/reviews}; TMPD=${TMPD:-/var/tmp}; PAUSE=${PAUSE:-20}; SWEEP=${SWEEP:-75}; TRIES=${TRIES:-40}
NEW=$OPT/reviews.new; LIVE=$OPT/reviews; PREV=$OPT/reviews.prev-before-49be6e7; FAILED=$OPT/reviews.failed-49be6e7
HERE=$(cd "$(dirname "$0")" && pwd); LOOKED=$HERE/looked.txt; MADE=$HERE/made-new; PROBE=$HERE/probe.txt; MARK=.release-49be6e7; UNITS="reviews-api reviews-studio"; BUILDER=reviews-studio
LIVESUM=${LIVESUM:-ce692bc2a1949040a94c7ac3bf003d48fd2207f9bf3abe57f0b65f5cfab3270d}
say() { echo "[$(date -u +%H:%M:%S)] $*"; }
die() { say "STOP: $*"; exit 1; }
code() { curl -s -m 10 -o /dev/null -w '%{http_code}' "$@" || true; }
has() { local want=$1; shift; case "$(curl -s -m 10 "$@" || true)" in *"$want"*) return 0;; *) return 1;; esac; }
api_ok() { local b=$1; shift; [ "$(code "$@" "$b/healthz")" = 200 ] && [ "$(code "$@" "$b/readyz")" = 200 ] || { say "api health"; return 1; }; }
page_ok() { local b=$1; shift
  curl -s -m 10 "$@" "$b/" | grep -qE '<title>[^<]*Reviews' || { say "the page"; return 1; } # the title differs between the two versions
  has 'archway-reviews-studio' "$@" "$b/api/session" || { say "sign-in settings"; return 1; }
  [ "$(code "$@" "$b/api/v1/admin/setup")" = 401 ] || { say "admin data without sign-in must be refused"; return 1; }
  has '"frame":null' "$@" "$b/api/console/frame" || { say "shared menu address"; return 1; }
}
script_of() { grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$1/apps/admin/dist/client/index.html" 2>/dev/null | head -1 || true; }
serves() { local tree=$1 b=$2 s; shift 2; s=$(script_of "$tree"); [ -n "$s" ] && has "$s" "$@" "$b/" || { say "the page is not the one of $(basename "$tree")"; return 1; }; }
public_ok() { api_ok https://api.reviews.archwayai.com || return 1
  for h in reviews api.reviews; do [ "$(code https://$h.archwayai.com/metrics)" = 404 ] || { say "metrics on $h"; return 1; }; done; }
units_ok() { for u in $UNITS; do [ "$(systemctl is-active $u || true)" = active ] || { say "$u is not active"; return 1; }; done; }
live_is_known() { [ "$(cd "$LIVE" && find src migrations scripts apps/admin/src package.json pnpm-lock.yaml -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64)" = "$LIVESUM" ]; }
restarts() { local u; for u in $UNITS; do systemctl show -p NRestarts --value "$u" || true; done | tr '\n' ' '; }
probe() { # the reviews of one real product, as a shop reads them. Gives a checksum of the review ids. The address goes to no log.
  local ids; ids=$(curl -s -m 10 "$1$(cat "$PROBE")?t=$(date +%s%N)" | grep -oE '"id":"[^"]+"' | LC_ALL=C sort) || true; if [ -n "$ids" ]; then printf %s "$ids" | sha256sum | cut -c1-64; fi; }
start_units() { systemctl reset-failed $UNITS 2>/dev/null || true; systemctl start $UNITS; }
stop_trials() { systemctl stop reviews-api-try reviews-studio-try reviews-db-step 2>/dev/null || true; }
backup() {
  say "backup"; systemctl start reviews-backup.service || die "the backup failed"
  local dump; dump=$(find "$BACKUPS" -type f -mmin -10 -size +1k | sort | tail -1); [ -n "$dump" ] || die "no fresh backup"
  case $dump in *.dump) pg_restore --list "$dump" > /dev/null || die "the backup cannot be read";; esac; say "backup $(basename "$dump")"
}
db() { # look, step or after. TREE is the folder with the new version. A user of its own. The address of the database never appears in a command.
  systemd-run --quiet --collect --wait --pipe --unit="reviews-db-$1" -p DynamicUser=yes -p WorkingDirectory="${TREE:-$NEW}" -p EnvironmentFile="$ETC/reviews-migration.env" \
    -p MemoryMax=768M -p NoNewPrivileges=yes -p ProtectSystem=strict -p PrivateTmp=yes -p RuntimeMaxSec=240 /usr/bin/node "$HERE/db.mjs" "$1"; }
look() { # reads the database, $1 is the file for the answer
  db look > "$1.raw" 2>&1 && grep -qx LOOKED "$1.raw" || { grep -v '^PROBE ' "$1.raw" || true; rm -f "$1.raw"; return 1; }
  ( umask 077; sed -n 's/^PROBE //p' "$1.raw" > "$PROBE" ); grep -v '^PROBE ' "$1.raw" > "$1"; rm -f "$1.raw"; cat "$1"
}
must_read() { grep -oE '^store [0-9]+:|questions not on the card: [0-9]+|on shown reviews [0-9]+|Shopify connection: .*' "$1" || true; } # what a person reads before the switch
db_step() { local r=0; db step > "$HERE/step.txt" 2>&1 || r=$?; cat "$HERE/step.txt"; [ $r = 0 ] && grep -qx "STEP DONE" "$HERE/step.txt"; } # a step that somebody stopped can end with 0
API_ARGS="--max-old-space-size=512 --max-http-header-size=16384 src/runtime/server.ts"; STUDIO_ARGS="--max-old-space-size=384 --max-http-header-size=16384 apps/admin/src/studio/server.ts"
starts_as_tried() { # the trial proves nothing if the services start with other words
  local x; for x in "reviews-api $API_ARGS" "reviews-studio $STUDIO_ARGS"; do
    case "$(systemctl show -p ExecStart --value "${x%% *}")" in *"/usr/bin/node ${x#* } ;"*) ;; *) say "${x%% *} starts in another way than the trial"; return 1;; esac; done; }
built() { ( cd "$1" && find apps packages extensions -name node_modules -prune -o -type d -name dist -print 2>/dev/null | LC_ALL=C sort ); }
same_builds() { local d all; all=$(built "$LIVE" || true); [ -n "$all" ] || { say "no built folder found in the live version"; return 1; }; for d in $all; do [ -n "$(find "$NEW/$d" -type f 2>/dev/null | head -1)" ] || { say "the new version has no $d"; return 1; }; done; }
failed_jobs() { journalctl -u reviews-api --since "$1" -o cat --no-pager 2>/dev/null | grep -c '^Maintenance failed' || true; }
try_one() { # unit, port, user, settings, memory, program and its arguments
  local unit=$1 port=$2 user=$3 settings=$4; shift 4
  [ -z "$(ss -ltnH "sport = :$port")" ] || { say "port $port is in use"; return 1; }
  systemd-run --quiet --collect --unit="$unit" --uid="$user" -p WorkingDirectory="$NEW" -p EnvironmentFile="$settings" -p MemoryMax=768M \
    -p NoNewPrivileges=yes -p ProtectSystem=strict -p PrivateTmp=yes -p RuntimeMaxSec=180 \
    /usr/bin/env NODE_ENV=production PORT="$port" HTTP_WORKERS=1 REVIEWS_DISABLE_BACKGROUND_WORKER=true /usr/bin/node "$@"
}
wait_for() { local end=$((SECONDS + TRIES)); while :; do [ "$(code -m 3 "$@")" = 200 ] && return 0; [ $SECONDS -lt $end ] || break; sleep 1; done; say "no answer on a spare port"; return 1; }
try_studio() {
  local ok=yes H='Host: reviews.archwayai.com' b=http://127.0.0.1:4499; say "try the new Studio on port 4499"
  try_one reviews-studio-try 4499 reviews-studio "$ETC/reviews-studio.env" $STUDIO_ARGS || return 1
  wait_for -H "$H" $b/ && page_ok $b -H "$H" && serves "$NEW" $b -H "$H" || ok=no
  systemctl stop reviews-studio-try 2>/dev/null || true; [ $ok = yes ]
}
reads_same() { [ "$(probe "$1")" = "$2" ] || { say "the new version reads other reviews of a product"; return 1; }; }
try_api() { # $1: the checksum of the probe. Its worker stays off.
  local ok=yes b=http://127.0.0.1:4498; say "try the new API on port 4498"
  try_one reviews-api-try 4498 reviews-api "$ETC/reviews-api.env" $API_ARGS || return 1
  wait_for $b/readyz && twice api_ok $b && twice reads_same $b "$1" || ok=no
  systemctl stop reviews-api-try 2>/dev/null || true; [ $ok = yes ]
}

prepare() {
  for p in "$PREV" "$FAILED"; do [ ! -e "$p" ] || die "$p exists already"; done
  if [ -e "$MADE" ]; then say "clearing the earlier preparation"; rm -rf "$NEW" "$LOOKED" "$LOOKED.new" "$PROBE"; fi
  [ ! -e "$NEW" ] || die "$NEW exists already, and this release did not make it"
  units_ok || die "a service is down before the release"; public_ok || die "a public address is wrong before the release"
  page_ok https://reviews.archwayai.com || die "the page is wrong before the release"
  live_is_known || die "the live version is not the one this release was tested against. Somebody changed it."
  starts_as_tried || die "the services have changed"
  [ -z "$(find "$LIVE" -maxdepth 1 \( -name '.env' -o -name '.env.local' -o -name '.env.production' \))" ] || die "$LIVE holds its own settings file"
  backup
  say "source"; touch "$MADE"; install -d -o $BUILDER -g $BUILDER -m 755 "$NEW"; runuser -u $BUILDER -- tar -x -C "$NEW"
  local home was; home=$(mktemp -d "$TMPD/reviews-build.XXXXXX"); chown $BUILDER:$BUILDER "$home"
  say "install and build"
  ( cd "$NEW" && nice -n 10 runuser -u $BUILDER -- env HOME="$home" CI=1 sh -c 'pnpm install --frozen-lockfile && pnpm run build:admin && pnpm install --prod --frozen-lockfile' ) > "$TMPD/reviews-build.log" 2>&1 \
    || die "install or build failed, see $TMPD/reviews-build.log"
  [ -s "$NEW/apps/admin/dist/client/index.html" ] && [ -n "$(script_of "$NEW")" ] || die "the page was not built"
  same_builds || die "a built folder is missing"
  touch "$NEW/$MARK"; echo 49be6e77 > "$NEW/.release-sha"; chown -hR root:root "$NEW"
  try_studio || die "the new Studio does not work on the spare port. Nothing live has changed."
  say "look at the database, read only"
  look "$LOOKED.new" || die "the database is not as expected. Nothing live has changed."
  [ -s "$PROBE" ] || die "no shown review to check with"
  was=$(probe https://api.reviews.archwayai.com); [ -n "$was" ] || die "the reviews of a product cannot be read"
  if grep -qE '^REVIEWS_SHADOW_MODE="?(1|true)"?$' "$ETC/reviews-api.env"; then echo "mail: shadow mode is on, customers get nothing" >> "$LOOKED.new"
  elif grep -qE '^MAIL_PROVIDER=.' "$ETC/reviews-api.env"; then echo "mail: a real mail service is set, customers get mail" >> "$LOOKED.new"
  else echo "mail: none is set, customers get nothing" >> "$LOOKED.new"; fi
  tail -1 "$LOOKED.new"; mv "$LOOKED.new" "$LOOKED"; say "PREPARED. Nothing live has changed."
}
ended() { # runs once, at every end of the script: an error, a stop from outside, or the normal end. Never inside a subprocess.
  local r=$?; trap - EXIT; trap '' TERM INT HUP; exec 1>&8 2>&1; [ $AWAY = yes ] || exit $r
  set +e; say "something failed on the way"; back; exit 1
}
twice() { "$@" || { say "checking once more"; sleep "$PAUSE"; "$@"; }; } # one lost answer must not decide
old_is_fine() { live_is_known && units_ok && public_ok && page_ok https://reviews.archwayai.com || return 1
  [ ! -s "$PROBE" ] || [ -n "$(probe https://api.reviews.archwayai.com)" ] || { say "the reviews of a product cannot be read"; return 1; }; }
left_behind() { # only reads and counts, after the version before runs again. It never changes how going back ends.
  local TREE=$FAILED; [ -d "$TREE" ] || TREE=$NEW; [ -d "$TREE" ] || return 0; db after 2>&1 || say "the counts could not be read"; }
old_again() { # before the folders moved
  say "starting 88c457d again, its folder was not touched"; stop_trials; start_units || true; sleep "$PAUSE"
  twice old_is_fine && say "BACK on the version before. Every check passed." || die "WENT BACK, BUT A CHECK FAILS. A person must look now."
  left_behind
}
new_is_fine() { # $1: restarts right after the start
  units_ok && public_ok && page_ok https://reviews.archwayai.com && serves "$LIVE" https://reviews.archwayai.com || return 1
  [ "$(restarts)" = "$1" ] || { say "a service crashed and was started again"; return 1; }
  [ -n "$(probe https://api.reviews.archwayai.com)" ] || { say "the reviews of a product cannot be read"; return 1; } # a review may have been published meanwhile
}
switch() {
  local was first before start
  [ -e "$NEW/$MARK" ] && [ -n "$(script_of "$NEW")" ] && [ -s "$LOOKED" ] || die "run prepare first"; [ ! -e "$PREV" ] || die "switched already"
  [ -n "$(find "$LOOKED" -mmin -1440)" ] || die "the preparation is older than a day. Prepare again."
  units_ok || die "a service is down before the switch"; live_is_known || die "the live version changed since prepare"; starts_as_tried || die "the services have changed"
  look "$HERE/looked-again.txt" || die "the database is not as expected. Nothing live has changed."; [ -s "$PROBE" ] || die "no shown review to check with"
  ! grep -q 'NOTE, its address' "$HERE/looked-again.txt" || die "ratings would stop reaching Shopify. Nothing live has changed."
  [ "$(must_read "$LOOKED")" = "$(must_read "$HERE/looked-again.txt")" ] || die "the answers that leave the cards or the Shopify connection changed since prepare. Nothing live has changed. Prepare again and read them."
  backup
  was=$(probe https://api.reviews.archwayai.com); [ -n "$was" ] || die "the reviews of a product cannot be read before the switch"
  try_studio || die "the new Studio does not work on the spare port. Nothing live has changed."
  before=$(failed_jobs "-1h")
  live_is_known || die "the live version changed during the trials. Nothing was stopped."
  trap ended EXIT; trap 'exit 143' TERM INT HUP; AWAY=yes
  say "stop"; systemctl stop $UNITS
  say "database step"; db_step || die "the database step did not finish"
  try_api "$was" || die "the new API does not work on the changed database"
  mv "$LIVE" "$PREV"; mv "$NEW" "$LIVE"; rm -f "$MADE"; start=$(date +%s); start_units; say "started"; first=$(restarts); sleep "$PAUSE"
  twice new_is_fine "$first" || die "a check failed"
  AWAY=no; say "SWITCHED. Every check passed."
  sleep "$SWEEP" # the background worker runs once a minute
  say "background jobs that failed: $(failed_jobs "@$start") since the start, $before in the hour before"
}
back() { # from every point. The database keeps its new files once the step is done, 88c457d was tested on them.
  trap "" TERM INT HUP # nobody can stop it halfway
  if [ ! -d "$PREV" ]; then [ $AWAY = yes ] || live_is_known || die "there is nothing to go back from"; old_again; return; fi
  [ ! -d "$LIVE" ] || [ -e "$LIVE/$MARK" ] || die "the live version is a later one, this script must not replace it"
  say "going back to 88c457d"; systemctl stop $UNITS || true
  if [ -d "$LIVE" ]; then mv "$LIVE" "$FAILED" || { start_units || true; die "the new version could not be moved away. It was started again. A person must look now."; }; fi; mv "$PREV" "$LIVE" || true; start_units || true; sleep "$PAUSE"
  twice old_is_fine && say "BACK on the version before. Every check passed." || die "WENT BACK, BUT A CHECK FAILS. A person must look now."
  left_behind
}
status() { units_ok && say "services active"; ls -d "$OPT"/reviews*; public_ok && say "public addresses as before"; if live_is_known; then say "88c457d is live"; elif [ -e "$LIVE/$MARK" ]; then say "49be6e7 is live. After going back this would be left behind:"; TREE=$LIVE db after 2>&1 || say "the counts could not be read"; else say "another version is live"; fi; }
case "${1:-}" in prepare|switch|back) exec 9> "$HERE/lock"; flock -n 9 || die "another step is running"; "$1";; status) status;; *) echo "prepare | switch | back | status"; exit 2;; esac
