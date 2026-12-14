#!/bin/sh
# Build-time checks of the Aloha browser in /opt/aloha-browser (unpacked by the `chromium` stage). The executable is
# aloha_browser; no headless_shell or chrome name is left in the image. Adapted from
# ../alohajet-contree/chromium/install-chromium.sh.
set -eux
dest=/opt/aloha-browser
chrome=$dest/aloha_browser
test -f "$chrome" && test ! -L "$chrome"
test -x "$chrome"
if ls "$dest" | grep -qiE 'chromium|pdf|^chrome$|^headless_shell$'; then
	echo "check-chromium: an old name is left in $dest" >&2
	exit 1
fi
ls -la "$dest"
ldd "$chrome" >/tmp/ldd-chromium.txt
if grep 'not found' /tmp/ldd-chromium.txt; then
	echo "check-chromium: unresolved shared libraries" >&2
	exit 1
fi
for b in /opt/alohajet/bin/alohajet /opt/alohajet/bin/alohajet-agent /usr/local/bin/node; do
	if ldd "$b" | grep 'not found'; then
		echo "check-chromium: $b has unresolved shared libraries" >&2
		exit 1
	fi
done
"$chrome" --version

# Smoke only: a build container's seccomp/AppArmor need not allow user namespaces, so the sandbox itself is
# checked by docker/check.sh at run time, not here.
scratch=$(mktemp -d)
chown jet:jet "$scratch"
setpriv --reuid=jet --regid=jet --init-groups -- \
	env -i PATH=/usr/bin:/bin HOME="$scratch" TMPDIR="$scratch" \
	"$chrome" --headless=new --no-sandbox --screen-info={1280x800} --user-data-dir="$scratch/profile" \
	--no-first-run --dump-dom about:blank >/tmp/dom.txt
grep -qi '<html' /tmp/dom.txt
rm -rf "$scratch" /tmp/dom.txt /tmp/ldd-chromium.txt
