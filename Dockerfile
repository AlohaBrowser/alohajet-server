# aloha/alohajet-server:dev = aloha/alohajet-runtime:dev (docker/) + the gateway (gateway/, Node stdlib only).
# Build from this folder (the context is the project; .dockerignore lets only gateway/ in):
#   docker build -t aloha/alohajet-server:dev .
# Run (Chromium's sandbox needs the seccomp profile; see docker/README.md):
#   docker run --rm -p 8080:8080 --security-opt seccomp=docker/seccomp-chromium.json --shm-size=1g \
#     -e GATEWAY_API_KEYS=<key of 16+ chars> aloha/alohajet-server:dev
ARG RUNTIME_IMAGE=aloha/alohajet-runtime:dev
FROM ${RUNTIME_IMAGE}
LABEL org.opencontainers.image.source=https://github.com/AlohaBrowser/alohajet-server \
      org.opencontainers.image.description="AlohaJet + AlohaBrowser behind an HTTP/MCP gateway"

COPY --chown=root:root gateway/package.json /opt/gateway/package.json
COPY --chown=root:root gateway/src/ /opt/gateway/src/

# GATEWAY_* are left to gateway/src/config.js defaults (0.0.0.0:8080, /tmp/gateway): a baked GATEWAY_HOST would
# make GATEWAY_ALLOW_NO_AUTH=1 refuse to start.
ENV NODE_ENV=production

USER 10001:10001
WORKDIR /home/jet
EXPOSE 8080
# tini is PID 1: it forwards SIGTERM to the gateway (which drains) and reaps orphaned Chrome processes.
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/gateway/src/server.js"]
CMD []
