# 09. Build Runbook — реализация, запуск и сдача

## Перед стартом
- [ ] Открыть существующий репозиторий.
- [ ] Проверить ветку и рабочее дерево.
- [ ] Прочитать README и lockfile.
- [ ] Проверить Node/package manager и scripts.
- [ ] Найти существующие UI, API, DB и MCP интеграции.
- [ ] Не создавать новый проект поверх существующего.
- [ ] Сверить правила предварительной подготовки и сроки у организаторов.

## Разделение задач

### Разработчик A — Backend / AI / MCP
1. Domain и Zod schemas.
2. Catalog service.
3. Intent parser и LLM adapter.
4. Promise state machine.
5. MCP discovery/client.
6. Payment orchestration.
7. Timeout/unknown outcome handling.
8. Policy Engine.
9. Demo Delivery Adapter.
10. API и integration tests.

### Разработчик B — Frontend / Product
1. Design tokens.
2. Baseline storefront.
3. AI chat.
4. Promise Card.
5. Checkout/payment status.
6. Merchant console.
7. Timeline.
8. Tenant switch/onboarding.
9. Analytics.
10. Demo polish.

Сначала согласовать BuyerIntent, Product, Promise, PaymentStatus, TimelineEvent, API request/response и error model.

## Env
См. `.env.example`: DATABASE_URL, LLM provider/key/base URL/model, YOOKASSA_MCP_URL, YOOKASSA_MCP_TOKEN, APP_MODE, DEMO_TENANT_ID, APP_BASE_URL. `ENCRYPTION_KEY` нужен только если реализовано шифрование tenant secrets.

## Локальный запуск
Codex сначала определяет package manager и scripts в существующем проекте, затем фиксирует точные команды в README.

Общий порядок:
1. установить зависимости;
2. скопировать `.env.example` в фактический env-файл проекта;
3. локально заполнить собственные test keys;
4. запустить миграции/seed;
5. запустить dev server;
6. проверить seed flow;
7. выполнить MCP smoke test при наличии test token.

Не угадывать команды, если scripts отличаются.

## Git
- Не создавать фиктивные даты.
- Не подменять author/committer timestamps.
- Делать небольшие реальные коммиты по мере работы, если это разрешено.
- До хакатона уточнить у организаторов, какая предварительная подготовка разрешена.
- Сохранять понятные commit messages.

## Pre-demo checklist
- [ ] lint pass;
- [ ] typecheck pass;
- [ ] unit tests pass;
- [ ] integration tests pass или честно skipped из-за отсутствия token;
- [ ] production build pass;
- [ ] test MCP token активен;
- [ ] tools/list проверен;
- [ ] create_payment/get_payment протестированы;
- [ ] повторная оплата заблокирована;
- [ ] delivery simulator помечен SIMULATED;
- [ ] negative policy case работает;
- [ ] второй tenant переключается;
- [ ] backup recording готов;
- [ ] секретов нет в Git и logs.

## Финальный отчёт Codex
Перечислить реализованное, команды/результаты тестов, обнаруженные MCP tools, live calls, симуляции, отсутствующие secrets, известные ограничения и TODO с приоритетом.
