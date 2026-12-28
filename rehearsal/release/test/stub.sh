#!/bin/bash
# Stand-ins for the programs of the server. State: $T/run (yes or no), $T/db (old, new), $OPT/reviews/V (old, new). A file $T/fail-<x> breaks step x.
n=$(basename "$0"); echo "$n $*" | cut -c1-220 >> "$T/calls"; f() { [ -e "$T/fail-$1" ]; }; v() { cat "$OPT/reviews/V" 2>/dev/null || echo none; }
case $n in
 systemctl) case $1 in
   is-active) if [ "$(cat "$T/run")" != yes ] || { f units-new && [ "$(v)" = new ]; }; then echo failed; exit 3; else echo active; fi;;
   show) case "$*" in *ExecStart*) a="--max-old-space-size=512 --max-http-header-size=16384 src/runtime/server.ts"; case "$*" in *studio*) a="--max-old-space-size=384 --max-http-header-size=16384 apps/admin/src/studio/server.ts";; esac
       f start-line && a="$a --other"; echo "{ path=/usr/bin/node ; argv[]=/usr/bin/node $a ; ignore_errors=no ; }"; exit 0;; esac; c=$(cat "$T/crashes" 2>/dev/null || echo 0); echo "$c"; f crash && [ "$(v)" = new ] && echo $((c + 1)) > "$T/crashes"; exit 0;; reset-failed) exit 0;;
   start) if [ "$2" = reviews-backup.service ]; then f backup && exit 1; head -c 4000 /dev/urandom > "$BACKUPS/reviews-$RANDOM.dump"; exit 0; fi
     f start-new && [ "$(v)" = new ] && exit 1; f term-late && [ "$(v)" = new ] && { echo yes > "$T/run"; kill -TERM $PPID; sleep 0.2; exit 0; }; echo yes > "$T/run";;
   stop) case "$*" in *-try*) exit 0;; esac; echo stopped >> "$T/stopped"; f term && [ "$(v)" = old ] && { rm "$T/fail-term"; echo no > "$T/run"; kill -TERM $PPID; sleep 0.2; exit 0; }; f term-back && { rm "$T/fail-term-back"; echo no > "$T/run"; kill -TERM $PPID; sleep 0.2; exit 0; }; f stop && { rm "$T/fail-stop"; exit 1; }; echo no > "$T/run";; esac;;
 systemd-run) case "$*" in
   *reviews-db-look*) case "$*" in *"db.mjs look"*) :;; *) echo "looks with another program" >> "$T/broken";; esac; f look && { echo "PROBE /v1/pk_made_up/products/1/reviews"; echo "STOP: the database has files that the new version does not know"; exit 1; }
     f look-quiet && exit 0; if [ "$(cat "$T/db")" = old ]; then echo "database: 47 of 69 files are in, 22 to come"; else echo "database: NOTE, all files are in already, the step ran before"; fi; f no-probe || echo "PROBE /v1/pk_made_up/products/1/reviews"; echo LOOKED;;
   *reviews-db-step*) case "$*" in *"db.mjs step"*) :;; *) echo "steps with another program" >> "$T/broken";; esac; [ "$(cat "$T/run")" = no ] || echo "database step while the app runs" >> "$T/broken"; [ -d "$OPT/reviews.new" ] || echo "step without the new folder" >> "$T/broken"
     f step-term && { rm "$T/fail-step-term"; kill -TERM $PPID; sleep 0.3; exit 143; }; f step && { echo "STOP: the database is not built as in the rehearsal"; exit 1; }; f step-quiet && exit 0; echo new > "$T/db"; f step-lost && exit 1; echo "STEP DONE"; exit 0;;
   *reviews-studio-try*) [ -d "$OPT/reviews.new" ] || echo "trial without the new folder" >> "$T/broken"; f other-release && { echo x >> "$OPT/reviews/src/a"; echo other > "$OPT/reviews/V"; }; exit 0;;
   *reviews-api-try*) case "$*" in *REVIEWS_DISABLE_BACKGROUND_WORKER=true*) :;; *) echo "worker on in the trial" >> "$T/broken";; esac; [ -d "$OPT/reviews.new" ] || echo "trial without the new folder" >> "$T/broken"; [ "$(cat "$T/db")" = new ] || echo "the new API is tried on the old database" >> "$T/broken"; exit 0;; esac;;
 curl) u="${@: -1}"; w="$*"; c=404; body=; ver=$(v); up=$(cat "$T/run"); case $u in *:449[89]*) ver=new; up=yes;; esac
   if [ "$up" = yes ]; then case $u in
     */healthz) c=200; f blip && [ "$ver" = new ] && case $u in https*) rm "$T/fail-blip"; c=502;; esac;; */readyz) c=200; [ "$ver" = new ] && [ "$(cat "$T/db")" != new ] && c=503;; */api/v1/admin/setup) c=401; [ "$(cat "$T/run")" = yes ] || c=502;; */metrics) c=404;; */api/session) c=200; body='{"clientId":"archway-reviews-studio"}';;
     */products/1/reviews*) c=200; body='{"reviews":[{"id":"r2"},{"id":"r1"}]}'; f probe-trial && case $u in *:4498*) body='{"reviews":[{"id":"r1"}]}';; esac; f probe-new && [ "$ver" = new ] && case $u in https*) body='{"error":"x"}';; esac;;
     */api/console/frame) c=200; body='{"frame":null}';; */) c=200; if [ "$ver" = new ]; then body='<title>Archway Reviews</title>assets/index-NEW1.js'; else body='<title>Reviews · Connected store</title>assets/index-OLD1.js'; fi;; esac
     case $u in *:4498*) f try-api && c=500;; *:4499*) f try-studio && { c=500; body=x; };; https://api.*/readyz) f public-new && [ "$ver" = new ] && c=502; f public-old && [ "$ver" = old ] && [ -e "$T/stopped" ] && c=502;; https://reviews.archwayai.com/) f page-new && [ "$ver" = new ] && body='<title>Reviews</title>assets/index-OLD1.js';; esac
   else c=000; fi; case "$w" in *http_code*) printf %s $c;; *) printf %s "$body";; esac;;
 runuser) shift 3; case "$1" in tar) cat > /dev/null; mkdir -p "$OPT/reviews.new"; echo new > "$OPT/reviews.new/V";; *) f build && exit 1; f no-dist || { mkdir -p "$OPT/reviews.new/packages/w/dist"; echo w > "$OPT/reviews.new/packages/w/dist/w.js"; }; mkdir -p "$OPT/reviews.new/apps/admin/dist/client"; echo 'assets/other-1.js assets/index-NEW1.js' > "$OPT/reviews.new/apps/admin/dist/client/index.html";; esac;;
 install) mkdir -p "${@: -1}";; flock) f lock && exit 1; exit 0;; sha256sum) if [ -x /usr/bin/sha256sum ]; then /usr/bin/sha256sum "$@"; else shasum -a 256 "$@"; fi;; journalctl) echo "Maintenance failed deadlines"; echo other;; ss) f port && echo busy; case "$*" in *4498*) f port-api && echo busy;; esac; exit 0;; mv) f mv3 && [ "$1" = "$OPT/reviews" ] && case $2 in *failed*) exit 1;; esac; f mv1 && [ "$1" = "$OPT/reviews" ] && case $2 in *prev*) rm "$T/fail-mv1"; exit 1;; esac; f mv2 && [ "$1" = "$OPT/reviews.new" ] && exit 1; /bin/mv "$@";;
 *) :;;
esac
