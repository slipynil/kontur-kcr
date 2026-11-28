# Стек на dev-сервере

`server/compose.yaml` собирает всю систему **из готовых образов GHCR** — на сервере
ничего не билдится. Джобы `deploy-to-dev-server` в CI каждого сервиса (после
`docker-build-and-push`) сами копируют compose-файл и миграции gateway на сервер
и выполняют `pull` + `up -d` при пуше в `dev`.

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
| identity-db, clients-db, import-db, operator-work-db, client-history-db | `postgres:17` |
| rabbitmq | `rabbitmq:4` |

ИИ-помощник `ai-assistent` реализуется на Node.js 26.12 и TypeScript
(Vercel AI SDK 7, встроенный MCP TypeScript SDK v2). Инструменты чтения и Skills
уже есть в [`services/ai-assistent`](../services/ai-assistent/README.md);
сервис пока не развёрнут в этом стеке Compose.

Client History хранит хронику взаимодействия клиента ([ADR-0020](../docs/adr/0020-client-history-service.md)):
имена авторов читает во внутреннем API Gateway, наличие клиента — в Clients
(`CLIENT_HISTORY_GATEWAY_URL`, `CLIENT_HISTORY_CLIENTS_URL`, по умолчанию
`http://gateway:8080` и `http://clients:8000`). Публичного маршрута у сервиса пока
нет: чтение ленты через Gateway и источник фактов в Operator Work подключаются
отдельными задачами.

Миграции: Python-сервисы — one-shot контейнеры `alembic upgrade head` из тех же
образов (пересоздаются при смене образа); gateway — `migrate/migrate` с
SQL-файлами из `services/gateway/migrations`, которые CI кладёт рядом с compose.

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
