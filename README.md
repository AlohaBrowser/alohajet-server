# alohajet-server

AlohaJet (an AI agent that drives a browser) and AlohaBrowser (Aloha's headless browser with a built-in ad blocker) in
one container, behind an HTTP and MCP API. Self-hosted: the customer runs it in Docker or Kubernetes with their own
LLM (Nebius Token Factory, any OpenAI-compatible server such as vLLM or Ollama, or Aloha's knowledge graph).

Not tied to one cloud: the Nebius AI Cloud marketplace card is one of the targets (`marketplace/nebius/`).

## Layout

| Path | What |
|---|---|
| `gateway/` | the gateway in Node.js (standard library only): API keys, queue, concurrency limit, task tickets, MCP. API — `gateway/README.md` |
| `docker/` | the runtime image (Ubuntu noble + browser libraries + Node 22 + `alohajet` + `alohajet-agent` + AlohaBrowser), `build.sh`, checks, seccomp profile — `docker/README.md` |
| `Dockerfile` | the final image = runtime + `gateway/` |
| `helm/alohajet/` | Helm chart |
| `marketplace/nebius/` | the Nebius marketplace form (`values.form.json`) |

## Run the ready image

The image is private: `docker login ghcr.io` with a GitHub token that has `read:packages`.

```sh
docker pull ghcr.io/alohabrowser/alohajet-server:0.1.0
docker run --rm -p 8080:8080 --shm-size=1g \
  --security-opt seccomp=docker/seccomp-chromium.json \
  -e GATEWAY_API_KEYS=<client key, 16+ chars> \
  -e ALOHAJET_EMBEDDED_PROVIDER=local \
  -e ALOHAJET_EMBEDDED_BASE=https://api.tokenfactory.nebius.com/v1 \
  -e ALOHAJET_EMBEDDED_TOKEN \
  -e ALOHAJET_EMBEDDED_MODEL=deepseek-ai/DeepSeek-V4.1-Flash-1017 \
  -e ALOHAJET_LOCAL_SITE_TOOLS=dev \
  -e ALOHAJET_SNIPS_AUTOAPPROVE=1 \
  ghcr.io/alohabrowser/alohajet-server:0.1.0
```

`-e ALOHAJET_EMBEDDED_TOKEN` without a value passes the LLM key from your shell's environment: never write keys into
files or commands. Site tools from the knowledge graph: `ALOHAJET_LOCAL_SITE_TOOLS=prod|dev|off` (the tools for GitHub,
YouTube, Hugging Face, godbolt, Epoch AI and nebius.com are on `dev` only for now) and `ALOHAJET_SNIPS_AUTOAPPROVE=1` —
without it a server has no one to approve a tool run, and the agent walks the site by hand instead. Requests —
`gateway/README.md`, e.g.:

```sh
curl -s -X POST 'http://127.0.0.1:8080/v1/tasks?wait=180' -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"task":"Go to https://example.com and return the page title."}'
```

## Kubernetes

`helm/alohajet/`. The image is private, so create a pull secret first and pass it:

```sh
kubectl create secret docker-registry ghcr --docker-server=ghcr.io --docker-username=<login> --docker-password=<token with read:packages>
kubectl create secret generic tf --from-literal=api-key=<Token Factory key>
helm install alohajet helm/alohajet --set 'imagePullSecrets[0].name=ghcr' --set llm.existingSecret=tf --set siteTools.stand=dev
```

Inside the image the browser is `/opt/aloha-browser/aloha_browser`.

## Build from source

1. The browser: `aloha-browser-linux64-<version>-<build-id>.tar.gz` and its `.sha256` from this repository's
   GitHub Releases (`gh release download -R AlohaBrowser/alohajet-server`).
2. The agent binaries `alohajet` and `alohajet-agent` (with `*.resources`) are built from Aloha's private repositories.
   Without them, take them from the ready image: `docker create` it and `docker cp /opt/alohajet/bin/. ./jet/`.
3. `docker/build.sh` (paths through `ALOHAJET_CLI_BIN`, `ALOHAJET_AGENT_DIR`, `CHROMIUM_TARBALL`; see its header)
   builds `aloha/alohajet-runtime:dev`, then `docker build -t aloha/alohajet-server:dev .` from the repository root.
4. Checks: `IMAGE=aloha/alohajet-runtime:dev sh docker/check.sh`; gateway tests:
   `cd gateway && node --test test/*.test.js`.
