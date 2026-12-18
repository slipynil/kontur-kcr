# Контур КЦР — контроль передачи оригиналов документов

Веб-сервис объединяет квартальные данные о документах и работу операторов. Ключ клиента — код КЦР; одному ИНН могут соответствовать несколько кодов.

## Текущая стадия

Актуальная спецификация — [spec.md 1.5](spec.md); изменения требований зафиксированы в [ADR-0002](docs/adr/0002-quarter-imports-deadlines-and-data-removal.md).

## Документы

- [Руководство по эксплуатации для системного администратора, администратора и оператора](docs/operations/README.md)
- [Техническая спецификация](spec.md)
- [Актуальные юзкейсы](docs/use-cases.md)
- [API](docs/api/README.md), [модель данных](docs/db/README.md)
- [Локальный запуск и порты сервисов](docs/local-development.md)
- [e2e-тесты: установка mise и запуск](docs/e2e-tests.md)
- [Запуск стека на dev-сервере](server/README.md)
- [Архитектура C4 L2](docs/c4-l2-container-diagram.html), [ADR](docs/adr/)
- [Исходное ТЗ, обновлённое по разговору](docs/requirements/ТЗ.md)
- Исходные выгрузки и комментарии заказчика хранятся локально; актуальные решения отражены в [spec.md](spec.md) и [use-cases](docs/use-cases.md).

## Архитектура

Микросервисная архитектура: сервисы-владельцы данных используют отдельные PostgreSQL БД, физические FK существуют только внутри одной БД, связи между сервисами логические. ИИ-помощник `ai-assistent` работает без собственной БД и читает внутренние API. Полная диаграмма — [C4 L2](docs/c4-l2-container-diagram.html), решения — [ADR](docs/adr/).

| Сервис | Язык | Зона ответственности |
|---|---|---|
| Gateway / Identity | Go | Единственная точка входа: аутентификация и авторизация (JWT), роли `ADMIN`/`OPERATOR`, проксирование запросов во внутренние сервисы, CORS и таймауты |
| Clients Service | Python | Реестр клиентов (Код КЦР, ИНН, теги), квартальные срезы и журнал истории изменения статуса передачи документов, автоматический расчёт динамики, поиск по Коду КЦР и ИНН |
| Import Worker | Python | Фоновая обработка Excel-выгрузок: парсинг и валидация по правилам КЦР, дедупликация, отчёт об импорте, откат последнего пакета |
| Operator Work Service | Python | Атомарное закрепление клиентов за операторами, этапы работы, операционные события карточки (звонки, комментарии, письма, претензии), пулы под квартальный обзвон |
| Client History Service | Python | Хроника взаимодействия клиента: звонки, комментарии, смены ответственного, передача в обзвон и смены этапов ([ADR-0020](docs/adr/0020-client-history-service.md)) |
| ai-assistent | TypeScript | ИИ-помощник по данным сервиса: контекст перед звонком, ответы о состоянии и динамике со ссылками на события, приоритетные списки на обзвон; только чтение, облачный API внешнего провайдера ([ADR-0022](docs/adr/0022-ai-assistent-typescript-mcp.md)) |

Стек `ai-assistent`: Node.js 26.12, TypeScript, Vercel AI SDK 7, MCP TypeScript SDK v2 и Zod 4. MCP-сервер встроен в сервис; проверки выполняют ESLint, TypeScript и Jest с минимальным покрытием statements 50%. Код и команды запуска — в [`services/ai-assistent`](services/ai-assistent/README.md).

Взаимодействие: Gateway агрегирует данные Clients Service и Operator Work Service в публичной карточке клиента; импорт идёт асинхронно через RabbitMQ; Operator Work передаёт факты и команды очистки в Client History Service через outbox. LLM — облачный внешний API; ai-assistent читает данные внутренних сервисов инструментами встроенного MCP-сервера.

## Сервисы и CI-воркфлоу

| Воркфлоу | Путь | Стек |
|---|---|---|
| gateway-pr-checks | `services/gateway` | Go 1.27, golangci-lint |
| clients-service-pr-checks | `services/clients` | Python 3.14, Poetry, Ruff |
| import-worker-pr-checks | `services/import-worker` | Python 3.14, Poetry, Ruff |
| operator-work-service-pr-checks | `services/operator-work` | Python 3.14, Poetry, Ruff |
| client-history-service-pr-checks | `services/client-history` | Python 3.14, Poetry, Ruff |
| assistant-service-pr-checks | `services/ai-assistent` | Node.js 26.12, TypeScript, ESLint, Jest (покрытие ≥50%); сборка GHCR-образа и деплой ассистента при push в dev |
| frontend-pr-checks | `frontend` | Node.js 26.12, Next.js, ESLint, Jest |
| deploy | `server/compose.yaml` | ручной деплой стека на dev-сервер по кнопке (`workflow_dispatch`) |
