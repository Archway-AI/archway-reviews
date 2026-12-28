#!/bin/bash
# Runs server.sh against the stand-ins, one failure at a time, and checks where each case ends.
O=$(cd "$(dirname "$0")/.." && pwd); B=$(mktemp -d "${TMPDIR:-/tmp}/rel.XXXXXX"); bad=0 k=0 ran=0; SUM='shasum -a 256'; [ -x /usr/bin/sha256sum ] && SUM=/usr/bin/sha256sum
one() { # name | what breaks at prepare | what breaks at switch | live version at the end | database | services | last words | was Reviews stopped (yes or no)
  k=$((k + 1)); [ $((k % ${PARTS:-1})) = "${PART:-0}" ] || return 0; ran=$((ran + 1)) # PART=0..n-1 PARTS=n runs a share
  local name=$1; export T=$B/$RANDOM$RANDOM; export OPT=$T/opt ETC=$T/etc BACKUPS=$T/bak TMPD=$T/tmp PAUSE=0 TRIES=1 SWEEP=0; mkdir -p "$T/bin" "$OPT/reviews/apps/admin/src" "$OPT/reviews/src" "$OPT/reviews/migrations" "$OPT/reviews/scripts" "$ETC" "$BACKUPS" "$TMPD" "$T/rel"
  for x in systemctl systemd-run curl runuser install flock sha256sum journalctl ss chown pg_restore mv; do ln -s "$O/test/stub.sh" "$T/bin/$x"; done
  for x in src/a migrations/a scripts/a apps/admin/src/a package.json pnpm-lock.yaml; do echo "$x" > "$OPT/reviews/$x"; done; echo old > "$OPT/reviews/V"; mkdir "$OPT/reviews.prev-539e8eb"
  mkdir -p "$OPT/reviews/apps/admin/dist/client"; echo 'assets/index-OLD1.js' > "$OPT/reviews/apps/admin/dist/client/index.html"; echo 'REVIEWS_SHADOW_MODE=true' > "$ETC/reviews-api.env"; mkdir -p "$OPT/reviews/packages/w/dist"; echo w > "$OPT/reviews/packages/w/dist/w.js"; echo yes > "$T/run"; echo old > "$T/db"; cp "$O/server.sh" "$T/rel/"
  export LIVESUM=$(cd "$OPT/reviews" && find src migrations scripts apps/admin/src package.json pnpm-lock.yaml -type f -print0 | LC_ALL=C sort -z | xargs -0 $SUM | $SUM | cut -c1-64)
  go() { PATH=$T/bin:$PATH ${SHELL_UNDER_TEST:-/bin/bash} "$T/rel/server.sh" "$1" < /dev/null > "$T/out-$1" 2>&1; echo $?; echo "$T/out-$1" > "$T/last"; }
  for x in $2; do touch "$T/fail-$x"; done; [ "$2" = changed ] && echo x >> "$OPT/reviews/src/a"; local r1 r2=- r3=-; r1=$(go prepare); rm -f "$T"/fail-*
  case $3 in none) ;; twice) r2=$(go switch); r3=$(go switch);; back) r2=$(go switch); r3=$(go back);; taken) rm -rf "$OPT/reviews.new"; cp -R "$OPT/reviews" "$OPT/reviews.new"; r2=$(go switch);; back-stuck) r2=$(go switch); touch "$T/fail-mv3"; r3=$(go back);; back-lost) r2=$(go switch); touch "$T/fail-mv4"; r3=$(go back);; status) r2=$(go switch); r3=$(go status); grep -q "left behind: 0" "$T/out-status" || echo "status without the counts" >> "$T/broken";; back-stopped) r2=$(go switch); touch "$T/fail-term-back"; r3=$(go back);; killed) r2=$(go switch); echo no > "$T/run"; rm -rf "$OPT/reviews.new"; mv "$OPT/reviews" "$OPT/reviews.x"; mv "$OPT/reviews.prev-before-49be6e7" "$OPT/reviews"; r3=$(go back);; later) r2=$(go switch); rm "$OPT/reviews/.release-49be6e7"; echo later > "$OPT/reviews/V"; r3=$(go back);; again-after-fail) touch "$T/fail-mv1"; r2=$(go switch); rm -f "$T/fail-mv1"; r3=$(go switch);; again-after-step) touch "$T/fail-step"; r2=$(go switch); rm -f "$T/fail-step"; r3=$(go switch);; prepare-again) r2=$(go prepare); r3=$(go switch);; foreign) rm "$T/rel/made-new"; r2=$(go prepare);; old-look) touch -t 202601010000 "$T/rel/looked.txt"; r2=$(go switch);; changed) echo x >> "$OPT/reviews/src/a"; r2=$(go switch);; *) for x in $3; do touch "$T/fail-$x"; done; r2=$(go switch);; esac
  local last; last=$(cat "$T/last"); last=$(grep -E 'STOP|PREPARED|SWITCHED|BACK|is live' "$last" | tail -1 | cut -c12-); case "$last" in SWITCHED*) grep -q "going back\|starting 88c457d" "$(cat "$T/last")" && echo "says switched after going back" >> "$T/broken";; esac
  local was=no; [ -e "$T/stopped" ] && was=yes; local got="$(cat "$OPT/reviews/V" 2>/dev/null || echo none) $(cat "$T/db") $(cat "$T/run") $was" ok=ok; [ "$got" = "$4 $5 $6 $8" ] && case "$last" in *"$7"*) ;; *) false;; esac && [ ! -e "$T/broken" ] && ! grep -q pk_made_up "$T"/out-* && [ "$(cat "$T"/out-* | grep -c 'going back to\|starting 88c457d')" -le "${9:-1}" ] || { ok=WRONG; bad=1; }
  case "$last" in "BACK on"*) [ ! -d "$OPT/reviews.new" ] && [ ! -d "$OPT/reviews.failed-49be6e7" ] || grep -q 'reviews-db-after' "$T/calls" || { echo "went back without the counts" >> "$T/broken"; ok=WRONG; bad=1; };; esac
  printf '%-6s %-34s prepare %s switch %s then %s | live, database, running, was stopped: %-15s | %s\n' "$ok" "$name" "$r1" "$r2" "$r3" "$got" "$last"; [ ! -e "$T/broken" ] || cat "$T/broken"
}
one "all good" "" ok new new yes "SWITCHED. Every" yes
one "all good, then back by hand" "" back old new yes "BACK on the version before" yes
one "killed after the stop, back by hand" "" killed old new yes "BACK on the version before" yes
one "back after a later release" "" later later new yes "must not replace it" yes
one "move fails, then switch again" "" again-after-fail new new yes "SWITCHED. Every" yes 1
one "switch twice" "" twice new new yes "run prepare first" yes
one "prepared twice" "" prepare-again new new yes "SWITCHED. Every" yes
one "build fails, then again" build prepare-again new new yes "SWITCHED. Every" yes
one "live version changed, prepare" changed none old old yes "Somebody changed it" no
one "live version changed, switch" "" changed old old yes "changed since prepare" no
one "start line differs, prepare" start-line none old old yes "the services have changed" no
one "start line differs, switch" "" start-line old old yes "the services have changed" no
one "backup fails, prepare" backup none old old yes "the backup failed" no
one "backup fails, switch" "" backup old old yes "the backup failed" no
one "build fails" build none old old yes "install or build failed" no
one "a built folder is missing" no-dist none old old yes "a built folder is missing" no
one "new Studio fails, prepare" try-studio none old old yes "Nothing live has changed" no
one "new Studio fails, switch" "" try-studio old old yes "Nothing live has changed" no
one "new API fails, switch" "" try-api old new yes "BACK on the version before" yes
one "trial reads other reviews, switch" "" probe-trial old new yes "BACK on the version before" yes
one "spare port taken, prepare" port none old old yes "Nothing live has changed" no
one "spare port taken, switch" "" port old old yes "Nothing live has changed" no
one "database not exact, prepare" look none old old yes "Nothing live has changed" no
one "database not exact, switch" "" look old old yes "Nothing live has changed" no
one "look ends without saying done" "" look-quiet old old yes "Nothing live has changed" no
one "no review to check with" no-probe none old old yes "no shown review" no
one "another step runs" lock none old old yes "another step is running" no
one "switch without prepare" build switch old old yes "run prepare first" no
one "a folder of somebody else" "" foreign old old yes "did not make it" no
one "preparation too old" "" old-look old old yes "older than a day" no
one "new folder replaced before the switch" "" taken old old yes "run prepare first" no
one "stop fails" "" stop old old yes "BACK on the version before" yes
one "stopped from outside" "" term old old yes "BACK on the version before" yes
one "stopped while the new one starts" "" term-late old new yes "BACK on the version before" yes
one "first folder move fails" "" mv1 old new yes "BACK on the version before" yes
one "second folder move fails" "" mv2 old new yes "BACK on the version before" yes
one "new version does not start" "" start-new old new yes "BACK on the version before" yes
one "a service dies" "" units-new old new yes "BACK on the version before" yes
one "a service crashes again and again" "" crash old new yes "BACK on the version before" yes
one "live reviews unreadable" "" probe-new old new yes "BACK on the version before" yes
one "public address fails" "" public-new old new yes "BACK on the version before" yes
one "old page is served" "" page-new old new yes "BACK on the version before" yes
one "one lost answer after the start" "" blip new new yes "SWITCHED. Every" yes
one "back by hand, stopped from outside" "" back-stopped old new yes "BACK on the version before" yes
one "another release during the trials" "" other-release other old yes "changed during the trials" no
one "back by hand, new folder stuck" "" back-stuck new new yes "could not be moved away" yes
one "check fails, new folder stuck" "" "public-new mv3" new new yes "could not be moved away" yes
one "back by hand, old folder stuck" "" back-lost none new yes "A person must look now" yes
one "Shopify note, switch" "" look-note old old yes "ratings would stop" no
one "counts changed since prepare" "" look-more old old yes "changed since prepare" no
one "status of the new version" "" status new new yes "49be6e7 is live" yes
one "one lost answer in the trial" "" blip-trial new new yes "SWITCHED. Every" yes
one "one lost list in the trial" "" probe-blip new new yes "SWITCHED. Every" yes
one "public fails, and the old one too" "" "public-new public-old" old new yes "A person must look now" yes
one "public fails, old reviews unreadable" "" "public-new probe-old" old new yes "A person must look now" yes
one "step fails, old reviews unreadable" "" "step probe-old" old old yes "A person must look now" yes
one "public fails, counts cannot be read" "" "public-new after" old new yes "BACK on the version before" yes
one "step fails, counts cannot be read" "" "step after" old old yes "BACK on the version before" yes
one "database step fails, nothing changed" "" step old old yes "BACK on the version before" yes
one "step fails, then switch again" "" again-after-step new new yes "SWITCHED. Every" yes
one "step ends without saying done" "" step-quiet old old yes "BACK on the version before" yes
one "step is done, its answer is lost" "" step-lost old new yes "BACK on the version before" yes
one "stopped during the database step" "" step-term old old yes "BACK on the version before" yes
one "spare port of the API taken" "" port-api old new yes "BACK on the version before" yes
rm -rf "$B"; [ $bad = 0 ] && echo "ALL $ran CASES END AS PLANNED" || echo "SOME CASES ARE WRONG"
