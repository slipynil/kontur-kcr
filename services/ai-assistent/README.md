# ai-assistent

ИИ-помощник на Node.js 26.12 и TypeScript по ADR-0022. Стек: Vercel AI SDK 7,
MCP TypeScript SDK v2, Zod 4; зависимости устанавливаются через npm.
Реализованы инструменты чтения, Skills и конфигурация провайдера. Публичные
summary/chat/filter-query и агент остаются следующим шагом реализации.
Сейчас публичный сервер отвечает только `/healthz`.

MCP: `http://127.0.0.1:8001/mcp`, Streamable HTTP, MCP 2026-07-28. Используется
per-request handler SDK v2 без сессий, БД и кэша клиентских данных. Порт MCP
слушает только loopback и не должен публиковаться через Docker/Gateway.

## Запуск и проверка

Node.js 26.12, `npm ci`, `npm run build`, `npm start`.
Проверки: `npm run typecheck`, `npm run lint`, `npm run test:coverage`.
ESLint проверяет код, TypeScript — типы, Jest — тесты и покрытие statements
не ниже 50% (порог задан в `jest.config.mjs` и используется в CI).
Skills остаются в `skills/` рядом с `dist/` при упаковке сервиса.

Production-образ собирается из `Dockerfile` этого каталога: в runtime входят
`dist/`, Skills и только production-зависимости; процесс работает от пользователя
`node`. CI публикует `kontur-kcr-ai-assistent` в GHCR после проверок, при push
в `dev` обновляет сервис в серверном Compose и ждёт успешного `/healthz`.
Настройки окружения, ручной запуск и откат — в
[`server/README.md`](../../server/README.md#деплой-ии-помощника), шаблон —
[`server/.env.example`](../../server/.env.example).

| Переменная | По умолчанию |
|---|---|
| `ASSISTANT_PORT` | `8000`, интерфейс `0.0.0.0` |
| `ASSISTANT_MCP_PORT` | `8001`, интерфейс `127.0.0.1` |
| `AI_ASSISTENT_LOG_LEVEL` | `info` |
| `CLIENTS_ENDPOINT` | `http://clients:8000` |
| `OPERATOR_WORK_ENDPOINT` | `http://operator-work:8000` |
| `CLIENT_HISTORY_ENDPOINT` | `http://client-history:8000` |
| `ASSISTANT_UPSTREAM_TIMEOUT_MS` | `10000` |
| `ASSISTANT_PROVIDER_BASE_URL` | Не задан |
| `ASSISTANT_PROVIDER_API_KEY` | Не задан |
| `ASSISTANT_MODEL` | Не задан |

Адреса сервисов задаются без `/internal/v1`. Провайдер и модель не выбраны:
`createModel` создаёт адаптер OpenAI-compatible только при явной конфигурации
всех трёх параметров; иначе `ASSISTANT_UNAVAILABLE`. MCP работает без провайдера.
Другой API провайдера потребует соответствующего адаптера AI SDK после согласования.

## Договор с будущим агентом

Хост получает `X-User-Id`/`X-User-Role` от Gateway и передаёт их в HTTP-запросе
MCP. Для клиентских операций он добавляет `X-Assistant-Kcr-Code` из маршрута.
Этого заголовка нет в аргументах инструментов: модель не может выбрать клиента.
Публичные заголовки идентичности Gateway перезаписывает (ADR-0010).
Проверку видимости клиента Gateway выполняет до вызова ассистента.

- `get_client_card`: документы и текущее рабочее состояние; отсутствие цикла — null.
- `get_call_context`: факты, последние события и две записи журнала на исходный
  квартал. При неполной хронике точный номер звонка неизвестен; выполнение
  обещаний требует сравнения наблюдений, автоматически не утверждается.
- `get_snapshot_history`: страница журнала. Без квартала — MCP `input_required`.
  Ответ переносится протоколом в новый запрос; decline/cancel не запускают чтение.
- `get_history_events`: страница хроники, квартал фильтрует `work_quarter`.
- `query_clients`: только ADMIN без клиентского scope; фильтры передаются Clients,
  exclude_tags/assignment применяются до limit по всем страницам. Возвращается
  ограниченная выборка и полный total. `work_quarter` пока возвращается в
  `not_applied`, поскольку API current-assignees читает только текущий цикл.

Хост должен использовать MCP-клиент с `versionNegotiation.mode.pin=2026-07-28`.
SDK по умолчанию использует legacy-протокол. Для паузы в UI агенту нужен ручной
режим input_required; автоматическое выполнение проверено интеграционным тестом.
Skills перечисляются через `SkillsClient.list()` и читаются с проверкой digest.
Результаты инструментов содержат только разрешённые поля, без контактов и
полных выгрузок. Ошибки не раскрывают тела ответов сервисов и адреса.

Приёмочные тесты используют настоящий HTTP MCP-клиент и тестовые внутренние API.
Облачная модель не вызывается; слепая бизнес-приёмка из §7 остаётся отдельным шагом.
