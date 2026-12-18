# Руководство системного администратора

Руководство описывает эксплуатацию стека «Контур КЦР» на Linux. Примеры используют каталог `/srv/kontur`, имя Compose-проекта `kontur-kcr` и готовые образы GHCR.

## Подготовить сервер

1. Установите Docker Engine с плагином Docker Compose. Проверьте `docker version` и `docker compose version`. Убедитесь, что сервер может скачивать образы и обращаться к согласованному провайдеру ИИ, если нужен чат.
2. Войдите в GHCR под учётной записью с доступом на чтение пакетов проекта. Для приватных образов используйте токен с правом `read:packages` и передайте его через `docker login ghcr.io --username <логин> --password-stdin`.
3. Проверьте, что в `/srv/kontur` доставлены `server/compose.yaml`, `server/.env.example` и `services/gateway/migrations/`. SQL-миграции Gateway монтируются в контейнер из этого каталога. Штатный деплой выполняется через GitHub Actions. Подробности доставки описаны в [документации сервера](../../server/README.md).
4. Создайте `server/.env` по шаблону и ограничьте доступ к файлу. Сохраните существующий файл при повторном развёртывании.

```bash
cd /srv/kontur
if [ ! -e server/.env ]; then
  install -m 600 server/.env.example server/.env
fi
```

Заполните `JWT_SECRET`, пароли `IDENTITY_DB_PASSWORD`, `CLIENTS_DB_PASSWORD`, `IMPORT_DB_PASSWORD`, `OPERATOR_WORK_DB_PASSWORD`, `CLIENT_HISTORY_DB_PASSWORD` и `IMPORT_RABBITMQ_PASSWORD`. Замените все значения `change-me`. Настройте `GHCR_OWNER` и `IMAGE_TAG` под развёртываемый выпуск. Храните рабочий `.env` и его копии в закрытом хранилище.

- `FRONTEND_HOST_PORT` задаёт порт веб-интерфейса на хосте, по умолчанию `80`. Если пользователи заходят через обратный прокси, настройте для него HTTPS и передавайте запросы `/api/v1` вместе с интерфейсом. Для потока чата отключите буферизацию ответа на маршруте `/api/v1/assistant/chat/`.
- `GATEWAY_HOST_PORT` задаёт порт Gateway на хосте, по умолчанию `8080`. Для браузера достаточно доступа к фронтенду. Ограничьте доступ к хостовому порту Gateway правилами сети. Оставьте базы, RabbitMQ и внутренние API в сети Compose.
- Внутри Compose фронтенд обращается к Gateway через `GATEWAY_INTERNAL_URL`, по умолчанию `http://gateway:8080`. При доступе браузера к API с другого origin укажите разрешённые адреса в `CORS_ALLOWED_ORIGINS`.

## Запустить стек

Выполняйте команды из `/srv/kontur`. Функция `stack` используется в дальнейших примерах для текущего сеанса Bash.

```bash
cd /srv/kontur
stack() {
  docker compose -p kontur-kcr --env-file server/.env -f server/compose.yaml "$@"
}

stack config --quiet
stack pull
stack up -d --wait --wait-timeout 120
stack ps -a
```

Приложения и базы должны быть в состоянии `Up`, а сервисы с проверкой готовности — `healthy`. Одноразовые контейнеры `gateway-migrate`, `clients-migrate`, `import-migrate` и `client-history-migrate` после успешного запуска завершаются с кодом `0`. При ошибке откройте логи соответствующей миграции.

Если база Identity пустая, создайте первого администратора. Пароль вводится в терминале без эха, а команда получает его через окружение.

```bash
read -rs -p 'Пароль первого администратора: ' ADMIN_PASSWORD
printf '\n'
export ADMIN_PASSWORD
stack run --rm -e ADMIN_LOGIN=admin -e ADMIN_PASSWORD gateway /usr/local/bin/seed-admin
unset ADMIN_PASSWORD
```

Откройте веб-интерфейс и войдите под созданной учётной записью. Проверьте, что открылись **Клиенты**, **Загрузка реестра** и **Пользователи**. Передайте адрес стенда и доступ администратору сервиса по защищённому каналу.

## Подключить чат с ассистентом

В `server/.env` заполните `ASSISTANT_PROVIDER_BASE_URL` базовым URL согласованного OpenAI-совместимого API, `ASSISTANT_PROVIDER_API_KEY` ключом и `ASSISTANT_MODEL` идентификатором модели у провайдера.

```bash
stack up -d --no-deps --wait --wait-timeout 90 ai-assistent
stack ps ai-assistent
stack logs --tail=100 ai-assistent
```

Проверка `/healthz` подтверждает запуск процесса. Для проверки доступа к модели откройте чат на тестовой карточке с известным остатком и задайте вопрос с указанием квартала. Проверьте, что ответ появился и совпадает с карточкой. Проверка с синтетическими данными подходит для первичного запуска и смены модели.

## Обновить версию или вернуть предыдущую

Перед обновлением запишите текущие теги образов, согласуйте окно работ и подготовьте проверенную резервную копию. На dev-сервере используйте **Actions → Deploy to Dev Server → Run workflow** для ветки `dev`, чтобы ручное обновление встало в очередь со штатными деплоями. Для ручного запуска из терминала сначала доставьте Compose и SQL-миграции Gateway от выбранной версии, затем выполните команды из раздела запуска.

После обновления проверьте `stack ps -a`, вход в интерфейс, открытие карточки и отчёта импорта. Если включён ассистент, проверьте ответ в чате. Проверьте обзор и ленту опубликованной карточки под ролью оператора.

Для возврата приложения выберите тег SHA, существующий у всех образов стека. Укажите его в `IMAGE_TAG` либо во входе `image_tag` ручного workflow. Для отдельного возврата ассистента используйте `ASSISTANT_IMAGE_TAG`, затем скачайте и пересоздайте `ai-assistent`. Смена образов сохраняет применённые миграции БД. До переключения проверьте совместимость предыдущей версии со схемами после обновления. Если требуется вернуть схемы и данные, восстановите согласованный комплект резервных копий.

## Создать резервную копию

Планируйте резервное копирование в окно обслуживания. Согласуйте с администратором завершение загрузок, откатов и ручных удалений. Перекройте вход в приложение на время копирования, например остановите `frontend`, `gateway` и `import-api`:

```bash
stack stop frontend gateway import-api
stack exec -T import-db sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT id, created_at
FROM import_batches
WHERE status = 'PROCESSING'
ORDER BY created_at;
SQL
stack exec -T rabbitmq rabbitmqctl list_queues name messages_ready messages_unacknowledged
```

Дождитесь, пока запрос вернёт ноль строк, а в очереди `import.jobs` останется ноль готовых и неподтверждённых сообщений. Если обработка зависла, сначала разберите сбой. Когда активные операции завершены, остановите оставшиеся процессы приложения, оставив PostgreSQL работающим.

```bash
stack stop import-worker operator-work clients client-history ai-assistent
(
  set -e
  umask 077
  mkdir -p backups
  backup_dir=$(mktemp -d "backups/kontur-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  stack images > "$backup_dir/images.txt"

  for db in identity-db clients-db import-db operator-work-db client-history-db; do
    stack exec -T "$db" sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
      > "$backup_dir/$db.dump"
    stack exec -T "$db" pg_restore --list < "$backup_dir/$db.dump" > /dev/null
  done

  printf 'Резервная копия: %s\n' "$backup_dir"
)
```

Сохраните дампы, список версий образов, Compose и миграции этого выпуска. Серверный `.env` храните в отдельном защищённом архиве. Пример рассчитан на стек без незавершённых импортов. Если требуется снять копию с ожидающими задачами, в согласованный снимок должны входить также тома RabbitMQ и файлов загрузок `rabbitmq_data` и `import_uploads`. Команды используют архивный формат PostgreSQL. [pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html), [pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html).

Проверьте результат копирования, затем возобновите работу командой `stack up -d --wait --wait-timeout 120` и выполните проверку после запуска. Для штатной остановки с сохранением томов используйте `stack stop`.

## Проверить восстановление

На отдельном закрытом стенде подготовьте Compose, миграции и версии образов из комплекта копии. Используйте отдельное имя проекта, пустые тома и свободные порты. Выполните команды из каталога восстановления с его `server/.env`. В `backup_dir` укажите каталог с дампами одного окна обслуживания.

```bash
recovery() {
  docker compose -p kontur-kcr-recovery --env-file server/.env -f server/compose.yaml "$@"
}

(
  set -e
  backup_dir=/path/to/backup
  recovery up -d --wait identity-db clients-db import-db operator-work-db client-history-db
  for db in identity-db clients-db import-db operator-work-db client-history-db; do
    recovery exec -T "$db" sh -c \
      'exec pg_restore --exit-on-error --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
      < "$backup_dir/$db.dump"
  done
)
```

После успешной загрузки всех пяти дампов запустите восстановленный стек командой `recovery up -d --wait --wait-timeout 120`. Проверьте вход, доступность реестра, остатки в известных карточках, историю обзвона и отчёты импорта. Переключайте пользователей на восстановленный экземпляр после этой проверки.

## Разобрать сбой

Запишите время по Москве, версию образа и действие пользователя. Используйте `stack ps -a` и `stack logs --since=30m <имя-сервиса>`. Состояние Gateway можно проверить на хосте по `http://127.0.0.1:8080/healthz`, подставив фактический порт.

| Симптом | Где искать причину |
|---|---|
| Приложение не открывается или API возвращает 502 | Проверьте `frontend` и `gateway`, проброс портов и `GATEWAY_INTERNAL_URL`. При наличии прокси проверьте его маршрут и ответ Gateway. |
| Контейнер миграций завершился с ошибкой | Смотрите логи контейнера миграции и соответствующей БД. Проверьте версию схемы, наличие файлов миграций, доступность БД и параметры подключения. |
| Не удаётся войти | Проверьте `gateway`, `identity-db` и завершение `gateway-migrate`. Если проблема у одного сотрудника, сверьте логин и статус учётной записи с администратором сервиса. |
| Импорт долго обрабатывается | Попросите ID пакета. Проверьте `import-api`, `import-worker`, `import-db` и `rabbitmq`. Затем проверьте логи `clients` и `operator-work`, если обработчик дошёл до применения данных. |
| Звонок сохранён, но лента не обновилась | Проверьте `operator-work` и `client-history`, в том числе доставку событий. Сверьте код КЦР и время события с данными оператора. |
| Ассистент возвращает 503 или прерывает ответ | Проверьте `ai-assistent`, доступ к провайдеру, выбранную модель и доступность внутренних сервисов. Повторите вопрос на тестовой карточке. |
| `pull` выдаёт `denied` или `manifest unknown` | При `denied` проверьте доступ серверной учётной записи к GHCR. При `manifest unknown` проверьте наличие выбранного тега для всех нужных образов. |

В заявку на поддержку включите стенд, время, версию, шаги воспроизведения, ID пакета или код КЦР и отрывок журнала. Уберите из журналов токены, пароли и строки подключения перед передачей.
