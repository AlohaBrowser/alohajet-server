# aloha/alohajet-runtime:dev — Ubuntu noble + Chrome libraries + Node 22 + alohajet/alohajet-agent + Aloha browser.
# Built by docker/build.sh from a context it assembles in ~/docker-ctx/nebius-gateway/runtime:
#   jet/alohajet, jet/alohajet-agent, jet/*.resources   (stripped copies, go-w)
#   <CHROMIUM_DIST>.tar.gz + .sha256 (aloha-browser-linux64-*, executable aloha_browser), check-chromium.sh, verify-image.sh
# Works with the legacy builder (no buildx on the build machine): the tarball is unpacked in its own stage, so
# only the unpacked tree, not the 120 MB archive, reaches the final image.
ARG NODE_IMAGE=node:22
ARG BASE_IMAGE=ubuntu:24.04

FROM ${NODE_IMAGE} AS node

FROM ${BASE_IMAGE} AS chromium
ARG CHROMIUM_DIST
COPY ${CHROMIUM_DIST}.tar.gz ${CHROMIUM_DIST}.tar.gz.sha256 /tmp/build/
RUN set -eux; \
	cd /tmp/build; \
	sha256sum -c "${CHROMIUM_DIST}.tar.gz.sha256"; \
	dest=/opt/aloha-browser; \
	mkdir -p "$dest"; \
	tar -xzf "${CHROMIUM_DIST}.tar.gz" -C "$dest" --strip-components=1 --no-same-owner; \
	chown -R root:root "$dest"; \
	chmod -R a+rX,go-w "$dest"

FROM ${BASE_IMAGE}

# The libraries Chrome needs: the same list as the ConTree team image 8fc2abab (its /var/log/apt/history.log),
# minus nodejs/unzip (Node comes from the official image; nothing unzips at run time), plus what alohajet-agent
# links (libjavascriptcoregtk-4.1-0 brings libglib2.0), tini as PID 1 (reaps Chrome's zombies) and an emoji font.
RUN set -eux; \
	export DEBIAN_FRONTEND=noninteractive; \
	apt-get update; \
	apt-get install -y --no-install-recommends \
		ca-certificates libcurl4t64 libsqlite3-0 zlib1g libstdc++6 \
		libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libcups2t64 libdrm2 libgbm1 \
		libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 libasound2t64 \
		fonts-liberation fonts-noto-color-emoji \
		libjavascriptcoregtk-4.1-0 \
		tini; \
	rm -rf /var/lib/apt/lists/*; \
	groupadd --gid 10001 jet; \
	useradd --uid 10001 --gid jet --create-home --home-dir /home/jet --shell /bin/bash jet

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY jet/ /opt/alohajet/bin/
COPY --from=chromium /opt/aloha-browser /opt/aloha-browser

# The stand and feature switches the ConTree image keeps in /opt/alohajet/etc/alohajet.env; here they are plain ENV,
# so a container (or the gateway's child) inherits them and `docker run -e` / a Kubernetes env overrides them.
ENV ALOHAJET_BROWSER=/opt/aloha-browser/aloha_browser \
	ALOHAJET_LLMDEX_STAND=dev \
	ALOHAJET_LINKEDIN_TOOLS=true \
	ALOHAJET_SNIPS_TOOLS=true \
	ALOHAJET_NEBIUS_MODELS=true \
	PATH=/opt/alohajet/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
	HOME=/home/jet \
	TMPDIR=/tmp

COPY check-chromium.sh verify-image.sh /tmp/build/
RUN sh /tmp/build/check-chromium.sh && sh /tmp/build/verify-image.sh

USER 10001:10001
WORKDIR /home/jet
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["alohajet", "--version"]
