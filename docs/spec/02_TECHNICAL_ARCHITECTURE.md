# 02. Technical Architecture — PROMISE.OS

## Архитектурный принцип
Модульный монолит для MVP. Не вводить микросервисы без необходимости. Бизнес-правила и финансовые инварианты реализуются кодом; LLM используется для понимания намерения и формирования предложений.

## Рекомендуемый стек
Если репозиторий не содержит работающего стека:
- Next.js App Router + TypeScript;
- React + Tailwind CSS;
- текущая UI-библиотека или shadcn/ui;
- PostgreSQL + Prisma (для локального MVP можно использовать существующую БД);
- Zod;
- LLM API со structured outputs/tool calling;
- официальный MCP TypeScript SDK;
- Vitest/Jest и Playwright.

Сначала проверить репозиторий и адаптироваться к нему. Не мигрировать стек без необходимости.

## Компоненты
**Presentation:** Storefront, Baseline catalog, AI Chat, Promise Card, Checkout, Merchant Mission Control, Timeline, Merchant Setup, Analytics.

**Application:** IntentUseCase, CatalogSearchUseCase, CreatePromiseUseCase, ApprovePromiseUseCase, CreatePaymentUseCase, RefreshPaymentStatusUseCase, ProcessFulfillmentEventUseCase, ProposeRecoveryUseCase, ApplyRecoveryUseCase, AnalyticsUseCase.

**Domain:** Tenant, Product, BuyerIntent, Promise, PromiseTerms, PaymentReference, DeliveryOption, MerchantPolicy, Approval, TimelineEvent.

**Infrastructure:** DB repository, LLM adapter, MCP client, Catalog adapter, Demo delivery adapter, audit/event repository.

## Agent loop
1. Принять сообщение.
2. Прочитать безопасный контекст текущего tenant.
3. Получить structured output BuyerIntent.
4. Провалидировать Zod schema.
5. Если есть missingInformation — задать вопрос.
6. Иначе искать товары в каталоге.
7. Получить проверенные цены/остатки/сроки.
8. Попросить модель ранжировать только переданные варианты.
9. Сервер пересчитывает сумму и условия.
10. Создать Promise.
11. Получить явное согласие покупателя.
12. Передать в payment service.
13. Payment service вызывает MCP по allowlist.
14. После оплаты покупателем — проверить `get_payment`.
15. Сохранить статусы и audit events.

Модель не получает прямой доступ к SQL, arbitrary HTTP, secrets или низкоуровневым платежным операциям.

## Минимальная схема данных

### merchants
`id`, `name`, `slug`, `timezone`, `currency`, `policy_json`, `created_at`.

### merchant_integrations
`id`, `merchant_id`, `provider`, `secret_reference`/encrypted token, `connection_status`, `last_checked_at`. Не хранить plaintext token без шифрования.

### catalog_items
`id`, `merchant_id`, `sku`, `name`, `description`, `price_minor`, `currency`, `stock`, `category`, `attributes_json`, `active`.

### customer_sessions
`id`, `merchant_id`, `created_at`, `mode` (`BASELINE`/`PROMISE_AI`), `anonymous_session_key`.

### promises
`id`, `merchant_id`, `session_id`, `goal`, `intent_json`, `terms_json`, `amount_minor`, `currency`, `deadline_at`, `status`, `approved_at`, `created_at`, `updated_at`.

### promise_items
`id`, `promise_id`, `catalog_item_id`, `sku_snapshot`, `title_snapshot`, `quantity`, `unit_price_minor`, `line_total_minor`.

### payments
`id`, `merchant_id`, `promise_id`, `provider`, `external_payment_id`, `provider_status`, `confirmation_url`, `amount_minor`, `currency`, `attempt_state`, `created_at`, `updated_at`.

### agent_runs
`id`, `merchant_id`, `promise_id`, `model`, `input_redacted`, `output_json`, `created_at`.

### agent_actions
`id`, `merchant_id`, `promise_id`, `action_type`, `proposal_json`, `policy_verdict`, `approval_required`, `status`, `created_at`.

### timeline_events
`id`, `merchant_id`, `promise_id`, `event_type`, `source`, `simulated`, `actor`, `metadata_json`, `occurred_at`.

### experiment_events
`id`, `merchant_id`, `session_id`, `mode`, `event_name`, `event_at`, `metadata_json`.

Все tenant-owned таблицы имеют `merchant_id`; запросы ограничиваются tenant scope на сервере.

## Состояния
Promise:
`DRAFT`, `NEEDS_CLARIFICATION`, `READY_FOR_APPROVAL`, `APPROVED`, `PAYMENT_PENDING`, `PAID`, `FULFILLMENT_MONITORING`, `AT_RISK`, `RECOVERY_PROPOSED`, `AWAITING_HUMAN`, `FULFILLED`, `FAILED`, `CANCELLED`.

Payment: сохранять оригинальный provider status; локальная нормализация не должна терять raw status. `PAID` только после `get_payment.status === "succeeded"`.

Fulfillment: ETA не равна `DELIVERED`. `FULFILLED` только по событию подтверждения.

## Целевые API-маршруты
- `POST /api/agent/message`
- `POST /api/promises`
- `POST /api/promises/:id/approve`
- `POST /api/payments/create`
- `GET /api/payments/:id/status`
- `GET /api/payments/list`
- `GET /api/promises/:id/timeline`
- `POST /api/demo/delivery-event`
- `POST /api/promises/:id/recovery/propose`
- `POST /api/promises/:id/recovery/apply`
- `GET/PATCH /api/merchant/config`
- `POST /api/merchant/catalog/import`
- `GET /api/merchant/mcp-status`
- `GET /api/analytics/comparison`
- `GET /api/analytics/roi`

Все входные данные валидировать на сервере. Ошибки — структурированные, без утечки секретов.

## Идемпотентность и ошибки
- Создать локальный payment intent с уникальным ограничением на активную попытку Promise.
- Использовать DB transaction/lock для конкурентных запросов.
- Не предполагать поддержку provider-side idempotency key инструментом MCP, если он не опубликован в схеме.
- При timeout после отправки запроса установить `OUTCOME_UNKNOWN`; не выполнять слепой повтор.
- Сверить `get_payments_list` в пределах доступных фильтров и description. Если нельзя однозначно сопоставить — ручная сверка.
- Сохранять безопасный tool trace; не писать токен и персональные данные.

## Webhook / polling
MCP server не обрабатывает входящие уведомления магазина. Для MVP — ручное обновление и ограниченный polling через `get_payment` с backoff. Webhook, если реализуется, — отдельная API-интеграция магазина и должна быть проверена по документации API.

## Деньги и время
- Деньги хранить в копейках (`integer`/`bigint`) или Decimal; не использовать JS float.
- Перед MCP формировать строку `amount.value` с нужной точностью.
- Валюту проверять на сервере.
- Deadline хранить как UTC timestamp и timezone для отображения; не хранить реальный срок только строкой `18:00`.

## Multi-tenant
- Tenant выбирается из авторизованной сессии/подписанного контекста, не из произвольного `merchantId` клиента.
- Все repository методы получают tenant scope.
- Для каждого реального магазина свой MCP token/secret reference.
- `gateway_id` не является универсальной мультиарендностью: это идентификатор субаккаунта в рамках магазина.
- Второй demo tenant без собственного токена помечается `SIMULATED / NO LIVE PAYMENT`.

## Security
Server-only MCP token; RBAC; tenant isolation; rate limiting; CSRF/origin checks для cookie sessions; защита от prompt injection; tool allowlist; Zod validation; audit trail; отсутствие карточных данных; dev/test/prod credentials.
