#!/bin/sh
# docker/build.sh: assembles the build context and builds aloha/alohajet-runtime:dev locally (never pushes).
#   ALOHAJET_CLI_BIN    default ../alohajet-cli/.build-linux/release/alohajet
#   ALOHAJET_AGENT_DIR  dir with alohajet-agent and *.resources
#                       (default ../alohajet/.build-pdf/x86_64-unknown-linux-gnu/release)
#   CHROMIUM_TARBALL    default ~/chromium-dist/aloha-browser-linux64-157.0.8103.39-20261207.tar.gz (+ .sha256)
#   RUNTIME_CTX         default ~/docker-ctx/nebius-gateway/runtime
#   RUNTIME_TAG         default aloha/alohajet-runtime:dev
#   NODE_IMAGE / BASE_IMAGE  default node:22 / ubuntu:24.04
# Extra arguments go to `docker build` as is (e.g. --no-cache). The legacy builder is used: no buildx here.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
parent=$(cd "$root/.." && pwd)
cli=${ALOHAJET_CLI_BIN:-$parent/alohajet-cli/.build-linux/release/alohajet}
agent=${ALOHAJET_AGENT_DIR:-$parent/alohajet/.build-pdf/x86_64-unknown-linux-gnu/release}
tarball=${CHROMIUM_TARBALL:-$HOME/chromium-dist/aloha-browser-linux64-157.0.8103.39-20261207.tar.gz}
ctx=${RUNTIME_CTX:-$HOME/docker-ctx/nebius-gateway/runtime}
tag=${RUNTIME_TAG:-aloha/alohajet-runtime:dev}

for f in "$cli" "$agent/alohajet-agent" "$tarball" "$tarball.sha256"; do
	[ -f "$f" ] || { echo "build.sh: missing $f" >&2; exit 1; }
done
ls -d "$agent"/*.resources >/dev/null

dist=$(basename "$tarball" .tar.gz)
mkdir -p "$ctx"
find "$ctx" -mindepth 1 -maxdepth 1 ! -name "$dist.tar.gz" -exec rm -rf {} +

# Stripped copies; the originals stay as built.
mkdir "$ctx/jet"
cp "$cli" "$ctx/jet/alohajet"
cp "$agent/alohajet-agent" "$ctx/jet/"
cp -r "$agent"/*.resources "$ctx/jet/"
strip "$ctx/jet/alohajet" "$ctx/jet/alohajet-agent"
# COPY keeps modes, and a chmod in a RUN would duplicate the 190 MB of binaries in a new layer.
chmod -R a+rX,go-w "$ctx/jet"

# The tarball is 120 MB: copied only when it changed, and checked against its .sha256 first.
(cd "$(dirname "$tarball")" && sha256sum -c --quiet "$dist.tar.gz.sha256")
cp "$tarball.sha256" "$ctx/"
if ! (cd "$ctx" && sha256sum -c --quiet "$dist.tar.gz.sha256" 2>/dev/null); then
	cp "$tarball" "$ctx/"
fi
cp "$here/Dockerfile" "$here/check-chromium.sh" "$here/verify-image.sh" "$ctx/"
ls -la "$ctx" "$ctx/jet"

docker build "$ctx" \
	--build-arg CHROMIUM_DIST="$dist" \
	--build-arg NODE_IMAGE="${NODE_IMAGE:-node:22}" \
	--build-arg BASE_IMAGE="${BASE_IMAGE:-ubuntu:24.04}" \
	--tag "$tag" "$@"
docker image ls "$tag"
