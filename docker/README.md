# docker/ — runtime-образ `aloha/alohajet-runtime:dev`

Ubuntu 24.04 + библиотеки Chrome + Node 22 + `alohajet`/`alohajet-agent` + Aloha Chromium, пользователь `jet`
(10001:10001). Контракт — раздел 4 `../CLAUDE.md`. Всё только локально: образ никуда не пушится.

## Файлы

| Файл | Что |
|---|---|
| `Dockerfile` | multi-stage: `node:22` (только `/usr/local/bin/node`) → стадия `chromium` (sha256 + распаковка tarball) → `ubuntu:24.04` с apt, бинарниками и Chromium |
| `build.sh` | собирает контекст в `~/docker-ctx/nebius-gateway/runtime` (стрипнутые копии бинарников, tarball только при изменении) и вызывает `docker build` |
| `check-chromium.sh` | шаг сборки: `/opt/aloha-browser/aloha_browser` на месте, старых имён (`chrome`, `headless_shell`, `chromium`, `pdf`) нет, `ldd` всех бинарников, `--version`, дым-тест `--dump-dom` (с `--no-sandbox`, только в build) |
| `verify-image.sh` | последний шаг сборки: uid/gid jet, версии от jet, в образе нет `~/.alohajet`, device id, Terms; чистит `/tmp` |
| `seccomp-chromium.json` | seccomp-профиль для запуска: дефолтный профиль Docker/containerd + разрешение `chroot`, `clone`, `unshare` |
| `check.sh` | проверки готового образа; `--live` — плюс одна живая задача агента (тратит кредиты knowledge graph) |

## Сборка и проверка

```sh
docker/build.sh                 # ~1 мин при тёплом кэше; legacy builder (buildx на машине нет)
docker/check.sh                 # без LLM
docker/check.sh --live          # + одна задача агента
```

Переменные `build.sh`: `ALOHAJET_CLI_BIN` (по умолчанию `../alohajet-cli/.build-linux/release/alohajet`),
`ALOHAJET_AGENT_DIR` (`../alohajet/.build-pdf/x86_64-unknown-linux-gnu/release`), `CHROMIUM_TARBALL`
(`~/chromium-dist/aloha-browser-linux64-157.0.8103.39-20261207.tar.gz`, рядом `.sha256`), `RUNTIME_CTX`,
`RUNTIME_TAG`, `NODE_IMAGE`, `BASE_IMAGE`. `check.sh`: `IMAGE`, `RUN_OPTS`.

Сборщик здесь — legacy builder Docker (плагина buildx нет, sudo нет), поэтому без `RUN --mount`: tarball
распаковывается в отдельной стадии, в итоговый образ попадает только распакованный каталог.

## Что внутри

| Путь / переменная | Значение |
|---|---|
| `/usr/local/bin/node` | Node v22.23.5 из `node:22` (Debian 12, glibc 2.36 → работает на noble 2.39) |
| `/opt/alohajet/bin/alohajet` | `alohajet 0.4.4` (`alohajet-cli` `linux/main-merge` `d106e47` + `CDPPdfText.swift`, сборка 2026-12-07), стрипнут: 90 → 63 МБ |
| `/opt/alohajet/bin/alohajet-agent` + `AlohaJet_AgentRuntime.resources`, `AlohaJet_SealedRegions.resources` | из `../alohajet/.build-pdf`, стрипнут: 299 → 128 МБ; нужна `libjavascriptcoregtk-4.1-0` |
| `/opt/aloha-browser/` | `aloha_browser` (`Aloha 157.0.8103.39`, сборка `20261207`; это `headless_shell`, переименованный при упаковке), `chrome_crashpad_handler`, `*.pak`, `icudtl.dat`, `libEGL/libGLESv2/libvk_swiftshader/libvulkan.so.1`, `locales/` |
| `ALOHAJET_BROWSER` | `/opt/aloha-browser/aloha_browser` |
| `ALOHAJET_LLMDEX_STAND=dev`, `ALOHAJET_LINKEDIN_TOOLS=true`, `ALOHAJET_SNIPS_TOOLS=true`, `ALOHAJET_NEBIUS_MODELS=true` | те же значения, что в `/opt/alohajet/etc/alohajet.env` образа ConTree `8fc2abab`; здесь — обычные `ENV` |
| `PATH` | `/opt/alohajet/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` |
| `HOME=/home/jet`, `TMPDIR=/tmp`, `USER 10001:10001`, `WORKDIR /home/jet` | |
| `ENTRYPOINT ["/usr/bin/tini","--"]`, `CMD ["alohajet","--version"]` | tini — PID 1, собирает зомби Chrome |

apt-пакеты — список из `/var/log/apt/history.log` образа ConTree `8fc2abab` (прочитан `contree cat`, без VM) без
`nodejs`/`unzip`, плюс `libjavascriptcoregtk-4.1-0`, `fonts-noto-color-emoji`, `tini`. Обёртки `jet` из ConTree здесь
нет: она нужна там, потому что ConTree не переносит `ENV`/`USER` образа; в Docker это делает сам образ.

Размер (2026-12-09): `docker image inspect .Size` — 387 МБ (content size, сжатые слои), на диске — 1.4 ГБ
(`docker image ls`, DISK USAGE).

## Sandbox Chromium

Замеры 2026-12-09 на этой машине (Ubuntu 26.04, Docker 29.1.3, AppArmor + seccomp,
`kernel.apparmor_restrict_unprivileged_userns=1`); Chrome от `jet` без `--no-sandbox`:

| Опции `docker run` | Результат |
|---|---|
| ничего (дефолтный seccomp, AppArmor `docker-default`) | `FATAL … No usable sandbox!` |
| `--security-opt apparmor=unconfined` | `No usable sandbox!` |
| `--security-opt seccomp=unconfined` | работает |
| `--security-opt seccomp=unconfined --security-opt apparmor=unconfined` | **`No usable sandbox!`** |
| `--security-opt seccomp=docker/seccomp-chromium.json` (дефолт + `chroot`, `clone`, `unshare`) | **работает — рекомендуемый вариант** |
| то же + `--cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --tmpfs /home/jet` | работает (и `--launch open`) |
| дефолт + только `clone` или только `unshare` | `No usable sandbox!` — нужны оба |
| дефолт + `clone`, `unshare`, но `--cap-drop ALL` | `Check failed: ChrootToSafeEmptyDir()` — дефолт пускает `chroot` только при `CAP_SYS_CHROOT`, поэтому `chroot` тоже в профиле |

Почему так:
- Дефолтный seccomp-профиль Docker (и containerd `RuntimeDefault`) разрешает `clone`/`unshare` с флагами
  namespace только при `CAP_SYS_ADMIN`. Chrome строит свой sandbox на user namespace
  (`clone(CLONE_NEWUSER|CLONE_NEWPID|CLONE_NEWNET)`), SUID-хелпера в сборке нет — без user namespace sandbox'а нет.
- AppArmor на Ubuntu 23.10+ (`apparmor_restrict_unprivileged_userns=1`) запрещает user namespace **неограниченным**
  (unconfined) процессам. Профиль `docker-default` сам разрешает userns, поэтому `apparmor=unconfined` хуже, а не
  лучше: процесс попадает под общий запрет хоста. AppArmor трогать не надо.
- `seccomp-chromium.json` = `seccomp/default.json` из https://github.com/moby/profiles (ветка `main`, 2026-12-09) +
  одно правило `{"names":["chroot","clone","unshare"],"action":"SCMP_ACT_ALLOW"}` (`chroot` Chrome делает уже
  внутри своего user namespace, в пустой каталог). Остальной дефолт (в т.ч. запрет
  `mount`, `setns`, `bpf`, `clone3` → `ENOSYS`) сохранён. Это уже, чем `seccomp=unconfined` и тем более
  `--cap-add SYS_ADMIN`.
- Проверено, что sandbox действительно включён: renderer'ы живут в своих user и pid namespace (`check.sh`, п. 2).

Последний вариант — `--no-sandbox`. alohajet такого флага Chrome не передаёт и не даёт передать (из env он читает
только `ALOHAJET_CHROME_USER_AGENT`, `ALOHAJET_CHROME_PROXY`, `ALOHAJET_CHROME_MEDIA`), так что понадобится
скрипт-обёртка с `exec chrome --no-sandbox "$@"`, указанный в `ALOHAJET_BROWSER`. В образе её нет намеренно.

### Kubernetes

- `securityContext.seccompProfile.type: RuntimeDefault` — это тот же дефолт, что у Docker → `No usable sandbox`.
- **Рекомендуется** `type: Localhost`, `localhostProfile: profiles/seccomp-chromium.json`; файл должен лежать на
  каждом узле в `/var/lib/kubelet/seccomp/profiles/seccomp-chromium.json` (раскладывает DaemonSet или
  Security Profiles Operator). `Localhost` разрешён даже Pod Security Standard `restricted`.
- `type: Unconfined` тоже заработает (если AppArmor-профиль рантайма по умолчанию разрешает userns, как
  `docker-default` здесь), но его запрещает уже `baseline`, и это шире, чем нужно.
- `appArmorProfile` не ставить в `Unconfined` (на Ubuntu 23.10+ узлах ломает userns, см. таблицу).
- Совместимо с `allowPrivilegeEscalation: false`, `runAsNonRoot: true`, `runAsUser: 10001`,
  `capabilities.drop: [ALL]`, `readOnlyRootFilesystem: true` (+ `emptyDir` на `/tmp` и `/home/jet`) — в Docker
  проверено эквивалентом (`check.sh`, п. 3b).
- На узле должны быть разрешены user namespace: `user.max_user_namespaces > 0`.

## /dev/shm

alohajet запускает Chrome с `--headless=new --window-size --screen-info --remote-debugging-port --user-data-dir
--no-first-run --no-default-browser-check --password-store=basic --use-mock-keychain about:blank`
(`../alohajet-cli/Sources/CDP/CDP.swift`, `launch`), **без `--disable-dev-shm-usage`** и без возможности его добавить.
Значит, Chrome держит общую память в `/dev/shm`, а в Docker это 64 МБ по умолчанию.

На одной вкладке 64 МБ хватило (en.wikipedia.org/wiki/Linux и lenta.ru открылись одинаково с 64 МБ и с 1 ГБ), но
при нескольких задачах на контейнер (`GATEWAY_CONCURRENCY`) и тяжёлых страницах нехватка `/dev/shm` роняет
renderer. Поэтому:
- Docker: `--shm-size=1g` (с запасом на 2 параллельных задачи);
- Kubernetes: том `emptyDir: {medium: Memory, sizeLimit: 1Gi}`, смонтированный в `/dev/shm`; он считается в лимит
  памяти контейнера.

## Итоговые флаги

```sh
docker run --rm --security-opt seccomp=docker/seccomp-chromium.json --shm-size=1g aloha/alohajet-runtime:dev \
  alohajet --launch open https://example.com
```
