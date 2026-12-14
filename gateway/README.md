# alohajet-gateway

HTTP-шлюз перед `alohajet -p '<задача>' --json --accept-terms`. Принимает задачи по сети, выдаёт номерки,
держит очередь и лимит параллельности, запускает каждую задачу отдельным процессом в своей группе с чистым
`HOME`, убивает группу по таймауту/отмене, разбирает последнюю строку stdout как JSON и отдаёт результат.
Node.js 22, только стандартная библиотека, без npm-зависимостей.

```
клиент ──HTTP /v1/tasks, /mcp──▶ шлюз ──spawn (без shell, detached)──▶ alohajet ─▶ alohajet-agent + Chromium
```

## Запуск

```sh
GATEWAY_API_KEYS="$(head -c 24 /dev/urandom | base64)" \
GATEWAY_ALOHAJET_BIN=/opt/alohajet/bin/alohajet \
ALOHAJET_BROWSER=/opt/aloha-browser/aloha_browser \
node src/server.js
```

Без ключей сервер не стартует (exit 2). Для локальной разработки — `GATEWAY_ALLOW_NO_AUTH=1`: тогда слушает только
`127.0.0.1` (другой `GATEWAY_HOST` — отказ).

### Переменные

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `GATEWAY_PORT` / `GATEWAY_HOST` | `8080` / `0.0.0.0` | где слушать |
| `GATEWAY_API_KEYS` | — | ключи через запятую, каждый ≥ 16 символов |
| `GATEWAY_ALLOW_NO_AUTH` | — | `1` — без ключей, только на `127.0.0.1` |
| `GATEWAY_CONCURRENCY` | `2` | задач одновременно |
| `GATEWAY_QUEUE_MAX` | `50` | ждущих задач; дальше `429` |
| `GATEWAY_TASK_TIMEOUT_SEC` | `300` | потолок на задачу (`timeoutSec` в запросе его не превышает) |
| `GATEWAY_RESULT_TTL_SEC` | `3600` | сколько хранить результат в памяти после завершения |
| `GATEWAY_MAX_WAIT_SEC` | `600` | потолок для `?wait=` |
| `GATEWAY_ALOHAJET_BIN` | `alohajet` | что запускать (ищется в `PATH`, если без `/`) |
| `GATEWAY_WORK_DIR` | `/tmp/gateway` | где создаются `HOME` задач; при старте удаляются оставшиеся каталоги с именем-UUID |
| `GATEWAY_SHUTDOWN_GRACE_SEC` | `25` | сколько по SIGTERM ждать идущие задачи до kill (меньше `terminationGracePeriodSeconds` = 30) |
| `GATEWAY_KILL_GRACE_MS` | `3000` | пауза между SIGTERM и SIGKILL группе процессов |
| `GATEWAY_DEBUG` | — | `1` — в ответах `exitCode` и `stderrTail` (хвост stderr, ≤ 8 КБ) |
| `GATEWAY_ENV_PASSTHROUGH` | — | дополнительные имена переменных для процесса задачи через запятую |

Процесс задачи получает только allowlist окружения шлюза: `ALOHAJET_*`, `NEBIUS_API_KEY`, `PATH`, `LANG`, `LC_*`,
`TZ`, `SSL_CERT_*`, `HTTP(S)_PROXY`/`NO_PROXY` и имена из `GATEWAY_ENV_PASSTHROUGH`; `GATEWAY_*` — никогда. Сверху
шлюз ставит `HOME`, `XDG_{CONFIG,CACHE,DATA,STATE}_HOME`, `TMPDIR` внутри свежего каталога задачи.

LLM: по умолчанию alohajet-agent ходит в knowledge graph Aloha (публичный виртуальный ключ в бинарнике, модель
`aloha-default`); пробрасывать ничего не нужно. Чистый `HOME` на задачу = новый анонимный device id knowledge graph на каждую
задачу (задать общий можно `ALOHAJET_DEVICE_ID`). Другой провайдер — по коду агента через
`ALOHAJET_EMBEDDED_PROVIDER` (`nebius|openai|anthropic|local`) + `ALOHAJET_EMBEDDED_TOKEN`/`_MODEL`/`_BASE`,
`NEBIUS_API_KEY`, `ALOHAJET_NEBIUS_BASE`; вживую через шлюз не проверялось.

## API

Ключ — `Authorization: Bearer <key>` или `X-API-Key: <key>`. Ключи сравниваются по SHA-256 через
`crypto.timingSafeEqual`, проверяются все. Задачу видит и отменяет только ключ, который её создал (чужой — `404`).
Ошибки — `{"error":{"code","message"}}`.

### POST /v1/tasks

```sh
curl -s -X POST http://127.0.0.1:8080/v1/tasks \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"task":"Go to https://example.com and return the page title.","timeoutSec":120}'
# 202 {"id":"dd24411b-…","status":"running"}      (или "queued", если слотов нет), Location: /v1/tasks/<id>
```

`?wait=N` — ждать до N секунд: готово — `200` с полным объектом задачи, нет — `202` с текущим состоянием. Обрыв
соединения во время ожидания задачу не отменяет.

`task` — непустая строка ≤ 8192 байт UTF-8 (`400` / `413`), тело ≤ 64 КБ (`413`), `timeoutSec` — целое ≥ 1
(`400`). Очередь полна — `429` + `Retry-After: 5`. Идёт остановка — `503`.

### GET /v1/tasks/{id}

```json
{
  "id": "dd24411b-349d-4052-b71a-4538d49aabf7",
  "status": "done",
  "result": {"finalText": "The page title is **Example Domain**.", "isSuccess": true,
             "completion": "end_turn", "failureReason": null},
  "error": null,
  "createdAt": "2026-12-09T08:38:13.177Z", "startedAt": "2026-12-09T08:38:13.178Z",
  "finishedAt": "2026-12-09T08:38:19.179Z", "seconds": 6
}
```

Статусы: `queued`, `running`, `done` (последняя строка stdout — JSON-объект; успех агента — `result.isSuccess`),
`failed` (нет JSON: падение, мусор, бинарник не найден — причина в `error`), `timeout`, `canceled`.

### DELETE /v1/tasks/{id}

Отмена: ждущая задача снимается сразу, идущей — SIGTERM группе, через `GATEWAY_KILL_GRACE_MS` — SIGKILL. Ответ
приходит после завершения (`status: "canceled"`). Для завершённой — no-op, `200` с её состоянием.

### GET /v1/tasks/{id}/events (SSE)

```sh
curl -N http://127.0.0.1:8080/v1/tasks/$ID/events -H "Authorization: Bearer $KEY"
# event: status
# data: {"id":"…","status":"running",…}
# …
# event: status
# data: {"id":"…","status":"done","result":{…}}
```

Каждая смена статуса — событие `status` с объектом задачи; поток закрывается на конечном статусе. Шагов агента пока
нет (alohajet не отдаёт прогресс в stdout в `--json`-режиме).

### POST /mcp (MCP, Streamable HTTP)

Без состояния, ответы `application/json`. Методы: `initialize`, `ping`, `tools/list`, `tools/call`; инструмент
`browse({task, timeoutSec?})` идёт через ту же очередь и ждёт результата.

```sh
curl -s http://127.0.0.1:8080/mcp -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browse","arguments":{"task":"Go to https://example.com and return the text of the only link on the page."}}}'
# {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"Learn more"}],"structuredContent":{…},"isError":false}}
```

Подключение в Claude Code: `claude mcp add --transport http alohajet http://host:8080/mcp --header "Authorization: Bearer $KEY"`.

### Служебные (без ключа)

- `GET /healthz` — `200 {"status":"ok"}`, пока процесс жив.
- `GET /readyz` — `200`/`503` с `checks`: `alohajet` (бинарник находится и исполняемый), `browser`
  (`ALOHAJET_BROWSER`, если задан), `workDir` (доступен на запись), `accepting` (не идёт остановка).
- `GET /metrics` — Prometheus-текст: `gateway_tasks_queued`, `gateway_tasks_running`, `gateway_tasks_stored`,
  `gateway_tasks_submitted_total`, `gateway_tasks_finished_total{status}`, `gateway_tasks_succeeded_total`,
  `gateway_tasks_rejected_total{reason}`, `gateway_task_duration_seconds_{sum,count}`.

## Как устроено выполнение

1. `mkdir GATEWAY_WORK_DIR/<id>` (0700, без `recursive` — если каталог уже есть, задача падает, а не наследует чужое).
2. `spawn(bin, ['-p', task, '--json', '--accept-terms'], {shell: false, detached: true, cwd: HOME, env: allowlist})` —
   своя группа процессов.
3. Таймер `timeoutSec`: SIGTERM группе, затем SIGKILL. После выхода главного процесса группа всё равно получает
   SIGKILL (Chrome и crashpad не переживают задачу), плюс страховка: процессы, у которых в argv путь каталога задачи
   (например, `--user-data-dir` под её `TMPDIR`), убиваются даже вне группы.
4. Результат — последняя непустая строка stdout как JSON (stdout держится до 4 МБ хвоста), stderr — хвост 8 КБ.
5. `rm -rf` каталога задачи. Текст задачи в памяти обнуляется после завершения.

Логи — JSON-строки в stdout: `listening`, `task_queued` (`taskBytes`, не текст), `task_started`, `task_finished`,
`http` (метод, путь без query, статус, мс, владелец — 12 hex-символов хеша ключа), `signal`, `shutdown_*`. Ни текста
задачи, ни ключей, ни значений env.

SIGTERM/SIGINT: перестать принимать (`readyz` → 503, POST → 503), снять очередь (`canceled`), ждать идущие до
`GATEWAY_SHUTDOWN_GRACE_SEC`, затем kill групп, удалить каталоги, exit 0. Второй сигнал — немедленный SIGKILL групп
и exit 1.

## Тесты

```sh
cd gateway && node --test test/*.test.js     # или npm test; ~6 с, без сети
```

Заглушка `test/fixtures/fake-alohajet.js` проверяет argv и по тексту задачи печатает JSON, падает, печатает мусор,
виснет (в т.ч. игнорируя SIGTERM), порождает внука в группе или процесс вне группы, отдаёт содержимое `HOME` и
список env. Покрыто: авторизация, валидация, очередь/лимит/429, `?wait`, таймаут и kill группы, отмена, удаление
`HOME`, TTL, env-allowlist, логи без текста задачи и ключей, healthz/readyz/metrics, отказ старта без ключей,
SIGTERM, SSE, MCP.

### Живая проверка на хосте (Ubuntu 26.04)

Локально `headless_shell` без `--no-sandbox` не стартует (AppArmor запрещает user namespaces), а alohajet этот
флаг не передаёт. Обход только для хоста — обёртка в `ALOHAJET_BROWSER`:

```sh
cat > /tmp/chrome-nosandbox <<'EOF'
#!/bin/sh
exec "$HOME/engines/aloha-20261119/headless_shell" --no-sandbox "$@"
EOF
chmod +x /tmp/chrome-nosandbox
GATEWAY_API_KEYS=... GATEWAY_HOST=127.0.0.1 \
GATEWAY_ALOHAJET_BIN=../../alohajet-cli/.build-linux/release/alohajet \
ALOHAJET_AGENT_BIN=../../alohajet/.build-pdf/x86_64-unknown-linux-gnu/release/alohajet-agent \
ALOHAJET_BROWSER=/tmp/chrome-nosandbox node src/server.js
```

В контейнере обёртка не нужна (см. `../docker/README.md` про seccomp/userns).
