#!/bin/sh
# Last build step: binaries and browser in place, user jet as the contract says, and nothing per-run
# (device id, accepted Terms, profiles) baked into the image.
set -eux
test "$(id -u jet)" = 10001
test "$(id -g jet)" = 10001
test -x /usr/local/bin/node
test -x /opt/alohajet/bin/alohajet
test -x /opt/alohajet/bin/alohajet-agent
test -x "$ALOHAJET_BROWSER"
"$ALOHAJET_BROWSER" --version | grep -q '^Aloha '
setpriv --reuid=jet --regid=jet --init-groups -- node --version
setpriv --reuid=jet --regid=jet --init-groups -- alohajet --version
rm -rf /home/jet/.alohajet /home/jet/.config /home/jet/.local /home/jet/.cache
if find /home/jet /root /opt/alohajet \( -iname '*device*' -o -iname '*terms*' \) | grep .; then
	echo "verify-image: per-run state baked into the image" >&2
	exit 1
fi
find /tmp -mindepth 1 -maxdepth 1 -exec rm -rf {} +
