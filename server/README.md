# Стек на dev-сервере

`server/compose.yaml` собирает всю систему **из готовых образов GHCR** — на сервере
ничего не билдится. Джобы `deploy-to-dev-server` в CI сервисов (после
`docker-build-and-push`) сами копируют compose-файл и миграции gateway на сервер
и выполняют `pull` + `up -d` при пуше в `dev`. Джоба ИИ-помощника обновляет только
`ai-assistent`; остальные сервисные джобы и ручной workflow обновляют весь стек.

## Одноразовая настройка сервера

Стек живёт в `/srv/kontur` (пути в deploy-джобах CI завязаны на этот каталог).

1. **Docker Engine + compose plugin** (если ещё нет):
   https://docs.docker.com/engine/install/

2. **Логин в GHCR** — образы приватные, без этого `pull` упадёт с `denied`.
   Нужен Classic PAT с правом `read:packages` (Settings → Developer settings →
   Personal access tokens):

   ```bash
   echo <TOKEN> | docker login ghcr.io -u slipynil --password-stdin
   ```

3. **Окружение стека**:

   ```bash
   mkdir -p /srv/kontur/server
   # server/.env.example попадает на сервер первой доставкой CI,
   # но проще создать его вручную заранее:
   editor /srv/kontur/server/.env   # по образцу .env.example из репозитория
   ```

   Все `change-me` заменить: `JWT_SECRET`,
   пароли пяти БД и RabbitMQ. Обязательно до первого деплоя: compose
   падает при отсутствующих обязательных переменных (`:?` в compose.yaml).
   Для Client History это `CLIENT_HISTORY_DB_PASSWORD`.

Первая доставка CI создаст `/srv/kontur/server/compose.yaml`,
`/srv/kontur/services/gateway/migrations/` и поднимет стек. Вручную запускать
`up` не требуется.

## Что развёрнуто

| Сервис | Образ GHCR |
|---|---|
| frontend | `kontur-kcr-frontend` (порт `${FRONTEND_HOST_PORT:-80}` → 3000) |
| gateway | `kontur-kcr-gateway` (порт `${GATEWAY_HOST_PORT:-8080}` → 8080) |
| clients | `kontur-kcr-clients` |
| import-api / import-worker | `kontur-kcr-import-worker` |
| operator-work | `kontur-kcr-operator-work` |
| client-history | `kontur-kcr-client-history` |
| ai-assistent | `kontur-kcr-ai-assistent` (HTTP 8000 внутри сети; MCP 8001 только на loopback контейнера) |
| identity-db, clients-db, import-db, operator-work-db, client-history-db | `postgres:17` |
| rabbitmq | `rabbitmq:4` |

Для архива исходных XLSX подключите доступный Import API сервер MinIO. Параметры `IMPORT_MINIO_*` передаются только в `import-api` из `server/.env`. Бакет создаётся и резервируется отдельно от Compose. Инструкция по ключам и проверке загрузки находится в [документации Import Worker](../services/import-worker/README.md#архив-исходных-xlsx-в-minio).

ИИ-помощник `ai-assistent` включён в Compose как отдельный сервис без БД и
томов. Стек — Node.js 26.12, TypeScript, Vercel AI SDK 7 и встроенный MCP
TypeScript SDK v2. Gateway использует сетевой alias `assistant:8000`.
Порты ассистента на хост не публикуются; MCP доступен только на
`127.0.0.1:8001` внутри контейнера. Проверка здоровья — `GET /healthz`.
Сейчас реализованы MCP-инструменты и Skills; публичные summary/chat/filter-query
и агент остаются следующим шагом. Здоровый контейнер подтверждает запуск
сервиса, а не готовность этих пользовательских функций.

Client History хранит хронику взаимодействия клиента ([ADR-0020](../docs/adr/0020-client-history-service.md)):
имена авторов читает во внутреннем API Gateway, наличие клиента — в Clients
(`CLIENT_HISTORY_GATEWAY_URL`, `CLIENT_HISTORY_CLIENTS_URL`, по умолчанию
`http://gateway:8080` и `http://clients:8000`). Публичного маршрута у сервиса пока
нет: чтение ленты через Gateway и источник фактов в Operator Work подключаются
отдельными задачами.

Миграции: Python-сервисы — one-shot контейнеры `alembic upgrade head` из тех же
образов (пересоздаются при смене образа); gateway — `migrate/migrate` с
SQL-файлами из `services/gateway/migrations`, которые CI кладёт рядом с compose.

## Деплой ИИ-помощника

Существующий workflow `assistant-service-pr-checks.yml` проверяет код и собирает
production-образ. В PR образ запускается для проверки `/healthz`, в GHCR ничего
не публикуется. Push в `dev` или `main` публикует теги `latest` и SHA коммита;
только push в `dev` запускает автоматический деплой на сервер. Нужны уже
используемые секреты GitHub Actions `SSH_HOST`, `SSH_USER`, `SSH_PRIVATE_KEY` и
доступ серверного Docker к GHCR (`read:packages`). Новые SSH-секреты не нужны.

Деплой копирует Compose, шаблон `.env.example` и миграции Gateway в `/srv/kontur`.
Файл `server/.env` сохраняется. Затем скачивается образ ассистента и пересоздаётся
только `ai-assistent`, без перезапуска других сервисов. Джоба использует общую
очередь `deploy-dev-server` и ожидает успешный healthcheck до 90 секунд;
если контейнер не стал healthy, деплой завершается ошибкой.

Настройки добавляются в `/srv/kontur/server/.env` по обновлённому шаблону:

| Переменная | Значение по умолчанию |
|---|---|
| `ASSISTANT_IMAGE_TAG` | Пусто — используется общий `IMAGE_TAG`, обычно `latest` |
| `AI_ASSISTENT_LOG_LEVEL` | `info` |
| `ASSISTANT_UPSTREAM_TIMEOUT_MS` | `10000` |
| `ASSISTANT_PROVIDER_BASE_URL` | Пусто; база согласованного OpenAI-compatible API |
| `ASSISTANT_PROVIDER_API_KEY` | Пусто; настоящий ключ хранится только в серверном `.env` |
| `ASSISTANT_MODEL` | Пусто; согласованный идентификатор модели |

Провайдер и модель пока не выбраны. Текущий MCP-сервис запускается с пустыми
настройками провайдера, поэтому для первого деплоя новые обязательные секреты
не нужны. Внутренние API заданы в Compose: `clients:8000`, `operator-work:8000`,
`client-history:8000`. Полный состав переменных — в
[`services/ai-assistent/README.md`](../services/ai-assistent/README.md).

Ручное обновление только ассистента на уже настроенном сервере:

```bash
cd /srv/kontur
docker compose --env-file server/.env -f server/compose.yaml pull ai-assistent
docker compose --env-file server/.env -f server/compose.yaml up -d --no-deps --wait --wait-timeout 90 ai-assistent
docker compose --env-file server/.env -f server/compose.yaml ps ai-assistent
docker compose --env-file server/.env -f server/compose.yaml logs --tail=100 ai-assistent
```

Для отката только ассистента задайте `ASSISTANT_IMAGE_TAG=<SHA>` в серверном
`.env` и повторите эти команды. Этот SHA должен существовать у образа
`kontur-kcr-ai-assistent`. Закреплённый тег сохраняется и при автоматических
деплоях; очистите `ASSISTANT_IMAGE_TAG`, чтобы вернуться к общему `IMAGE_TAG`.

## Ручной деплой из GitHub Actions

Воркфлоу **Deploy to Dev Server** (`.github/workflows/deploy.yml`) запускается
только по кнопке: **Actions → Deploy to Dev Server → Run workflow** (ветка `dev`).
Он выполняет те же шаги, что автодеплой: scp compose-файла и миграций gateway,
затем `pull` + `up -d`. Общий `concurrency`-group ставит его в очередь с
автоматическими деплоями.

Необязательный вход `image_tag` деплоит указанный тег образов (по умолчанию
`latest`). Тег разовый: он передаётся переменной окружения с приоритетом над
`server/.env` и не меняет файл на сервере. Годятся SHA коммитов, после которых
собрались **все** сервисы (например, большие мерджи); если у какого-то образа
тега нет, `pull` упадёт с `manifest unknown` — это fail-fast, стек не тронут.

## Первый администратор

Пользователи живут в Identity DB (`identity-db`, таблица `users`), но создать
админа через API нельзя — `POST /api/v1/users` требует роль `ADMIN`. Для этого
в образ gateway запечён бинарь `seed-admin` (`services/gateway/cmd/seed`):

```bash
cd /srv/kontur
docker compose --env-file server/.env -f server/compose.yaml run --rm \
  -e ADMIN_LOGIN=admin -e ADMIN_PASSWORD='надёжный пароль' \
  gateway /usr/local/bin/seed-admin
```

- `run` сам поднимет зависимости сервиса (identity-db + миграции) и подставит
  `IDENTITY_DSN` из окружения gateway — больше ничего настраивать не нужно;
- пароль: 8–72 символа, логин: до 64; повторный запуск с занятым логином
  завершится понятной ошибкой — перезапуск безопасен;
- чтобы пароль не остался в истории shell, вводите его без эха и передавайте
  переменной (эндпоинта смены пароля в API пока нет):

  ```bash
  read -rs ADMIN_PASSWORD
  docker compose --env-file server/.env -f server/compose.yaml run --rm \
    -e ADMIN_LOGIN=admin -e ADMIN_PASSWORD \
    gateway /usr/local/bin/seed-admin
  unset ADMIN_PASSWORD
  ```

После этого остальные пользователи заводятся через API/UI под админом.

## Полезные команды (на сервере)

```bash
cd /srv/kontur

# состояние стека и логи
docker compose --env-file server/.env -f server/compose.yaml ps
docker compose --env-file server/.env -f server/compose.yaml logs -f gateway

# ручной деплой (то же, что делает CI)
docker compose --env-file server/.env -f server/compose.yaml pull
docker compose --env-file server/.env -f server/compose.yaml up -d --remove-orphans
docker image prune -f

# остановка
docker compose --env-file server/.env -f server/compose.yaml down
```

## Откат на предыдущую версию

CI публикует неизменяемый тег по SHA коммита рядом с `latest`. Два способа:

1. **Разово, из UI:** Actions → Deploy to Dev Server → Run workflow →
   `image_tag` = SHA (коммит, после которого собрались все сервисы).
2. **Через `server/.env`:**

```bash
# SHA нужного коммита: Packages → kontur-kcr-<svc> → история версий в GHCR
IMAGE_TAG=<full-commit-sha>
```

и повторите `pull` + `up -d` (или дождитесь следующего деплоя — CI подхватит
значение из `.env`). Откат применяется ко всем сервисам стека сразу; верните
`IMAGE_TAG=latest`, когда CI догонит.

## Замечания

- **Порты не статические:** фронтенд и gateway публикуются на хостовые порты из
  `server/.env` (`FRONTEND_HOST_PORT`, `GATEWAY_HOST_PORT`).
- Frontend обращается к `/api/v1` текущего origin. Next.js проксирует запросы
  в `http://gateway:8080` внутри compose. Для другого внутреннего адреса образ
  собирается с `--build-arg GATEWAY_INTERNAL_URL=...`. Адрес сохраняется при сборке.
- `server/.env` не коммитится (общий шаблон `.env` в корневом `.gitignore`);
  менять переменные можно прямо на сервере — следующий деплой их подхватит.
