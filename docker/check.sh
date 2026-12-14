#!/bin/sh
# docker/check.sh [--live]: checks aloha/alohajet-runtime:dev locally and prints a summary.
#   1. versions as jet: alohajet, "$ALOHAJET_BROWSER" (Aloha 157.0.8103.39), node
#   2. --dump-dom about:blank WITHOUT --no-sandbox under the recommended flags, and renderers in their own
#      user/pid namespaces; plus the control: the same under Docker's default seccomp must fail
#   3. alohajet --launch open https://example.com (no LLM), then again with cap-drop ALL, no-new-privileges, read-only root
#   4. --live only: one real agent task (spends knowledge graph credits) with a fresh HOME -> isSuccess:true
#   5. no /home/jet/.alohajet and no accepted Terms in the image
# Env: IMAGE (default aloha/alohajet-runtime:dev), RUN_OPTS (default: our seccomp profile + --shm-size=1g).
set -u
here=$(cd "$(dirname "$0")" && pwd)
image=${IMAGE:-aloha/alohajet-runtime:dev}
run_opts=${RUN_OPTS:---security-opt seccomp=$here/seccomp-chromium.json --shm-size=1g}
live=0
[ "${1:-}" = --live ] && live=1

pass=0 fail=0 summary=
ok() { pass=$((pass + 1)); summary="$summary
  PASS  $1"; echo "PASS: $1"; }
bad() { fail=$((fail + 1)); summary="$summary
  FAIL  $1"; echo "FAIL: $1"; }
run() { docker run --rm $run_opts "$@"; }

echo "== image $image, docker run $run_opts"

echo "== 1. versions as jet"
out=$(run "$image" sh -c 'id -un; alohajet --version; "$ALOHAJET_BROWSER" --version; node --version' 2>&1)
echo "$out"
if echo "$out" | head -1 | grep -qx jet && echo "$out" | grep -q '^alohajet ' &&
	echo "$out" | grep -q '^Aloha 157\.0\.8103\.39' && echo "$out" | grep -q '^v22\.'; then
	ok "versions as jet: $(echo "$out" | tail -3 | tr '\n' ' ')"
else
	bad "versions as jet"
fi

echo "== 2. Chromium sandbox (no --no-sandbox)"
dump='p=$(mktemp -d); "$ALOHAJET_BROWSER" --headless=new --user-data-dir="$p/u" --no-first-run --dump-dom about:blank 2>"$p/err"; grep -m1 FATAL "$p/err" >&2'
out=$(run "$image" sh -c "$dump" 2>&1)
echo "$out"
if echo "$out" | grep -q '<html'; then ok "--dump-dom about:blank with the sandbox"; else bad "--dump-dom about:blank with the sandbox"; fi

out=$(run "$image" sh -c '
p=$(mktemp -d)
"$ALOHAJET_BROWSER" --headless=new --user-data-dir="$p/u" --no-first-run --remote-debugging-port=9222 \
	"data:text/html,<h1>sandbox</h1>" 2>/dev/null &
c=$!
sleep 4
me=$(readlink /proc/self/ns/user)
for pid in $(pgrep -f -- --type=renderer); do
	echo "renderer $pid $(readlink /proc/$pid/ns/user) $(readlink /proc/$pid/ns/pid) host-user=$me"
done
kill $c; wait $c 2>/dev/null' 2>&1)
echo "$out"
if echo "$out" | awk '$1 == "renderer" && $3 != substr($5, 11) { found = 1 } END { exit !found }'; then
	ok "renderers run in their own user namespace (namespace sandbox on)"
else
	bad "renderers in their own user namespace"
fi

out=$(docker run --rm --shm-size=1g "$image" sh -c "$dump" 2>&1)
if echo "$out" | grep -q 'No usable sandbox'; then
	ok "control: Docker's default seccomp -> 'No usable sandbox' (the profile is what makes it work)"
else
	echo "$out"
	echo "NOTE: Chromium started under Docker's default seccomp on this host; the profile may be unnecessary here"
fi

echo "== 3. alohajet --launch open https://example.com (no LLM)"
out=$(run "$image" alohajet --launch open https://example.com 2>&1)
echo "$out" | head -3
if echo "$out" | grep -q '^Opened: Example Domain'; then ok "--launch open example.com"; else bad "--launch open example.com"; fi

echo "== 3b. the same, hardened as a restricted Kubernetes pod (cap-drop ALL, no-new-privileges, read-only root)"
out=$(run --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
	--tmpfs /home/jet:uid=10001,gid=10001,mode=0700 "$image" alohajet --launch open https://example.com 2>&1)
echo "$out" | head -1
if echo "$out" | grep -q '^Opened: Example Domain'; then ok "hardened --launch open example.com"; else bad "hardened --launch open example.com"; fi

if [ "$live" = 1 ]; then
	echo "== 4. one live agent task (knowledge graph credits), fresh HOME on a tmpfs"
	start=$(date +%s)
	out=$(run --tmpfs /work:uid=10001,gid=10001,mode=0700 -e HOME=/work -w /work "$image" \
		alohajet -p 'Go to https://example.com and return the page title.' --json --accept-terms 2>/dev/null)
	secs=$(($(date +%s) - start))
	last=$(printf '%s\n' "$out" | tail -1)
	echo "$last"
	if printf '%s' "$last" | python3 -I -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("isSuccess") is True else 1)' 2>/dev/null; then
		ok "live task isSuccess:true in ${secs}s"
	else
		bad "live task (${secs}s)"
	fi
else
	echo "== 4. live task skipped (pass --live)"
fi

echo "== 5. no device id / accepted Terms in the image"
out=$(docker run --rm --user 0 --entrypoint sh "$image" -c '
ls -A /home/jet
test ! -e /home/jet/.alohajet || echo "HAS /home/jet/.alohajet"
find / -xdev \( -path /proc -o -path /sys \) -prune -o \( -name .alohajet -o -iname "*terms*accept*" -o -iname "*accepted*terms*" -o -iname "device-id*" -o -iname "device_id*" \) -print 2>/dev/null' 2>&1)
echo "$out"
if echo "$out" | grep -qE 'HAS|alohajet|terms|device'; then bad "per-run state in the image"; else ok "no ~/.alohajet, no Terms, no device id"; fi

size=$(docker image inspect --format '{{.Size}}' "$image")
echo "== size: $(awk -v s="$size" 'BEGIN { printf "%.0f MB", s / 1e6 }') ($size bytes)"
echo "== summary: $pass passed, $fail failed$summary"
[ "$fail" -eq 0 ]
