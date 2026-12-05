# 03. ЮKassa MCP — проверенная интеграционная спецификация

**Проверено по официальной документации ЮKassa 5 декабря 2026 г.** Перед разработкой и защитой повторно сверить справочник.

Официальные источники:
- https://yookassa.ru/developers/payment-acceptance/integration-scenarios/mcp-server/basics
- https://yookassa.ru/developers/payment-acceptance/integration-scenarios/mcp-server/tools
- https://yookassa.ru/developers/payment-acceptance/integration-scenarios/mcp-server/quick-start
- https://yookassa.ru/developers/payment-acceptance/integration-scenarios/mcp-server/configuration

## 1. Подключение
- URL: `https://mcp.yookassa.ru`
- Transport: Streamable HTTP.
- Protocol: JSON-RPC 2.0.
- Header: `Authorization: Bearer <MCP token>`.
- Protocol operations: `tools/list`, `tools/call`.

Пример общей структуры:
```json
{
  "name": "yookassa",
  "transport": "http",
  "url": "https://mcp.yookassa.ru",
  "headers": {
    "Authorization": "Bearer ${YOOKASSA_MCP_TOKEN}"
  }
}
```
Для backend-клиента использовать официальный MCP TypeScript SDK и актуальный Streamable HTTP transport. Не копировать устаревшие SDK snippets: проверить текущие exports/API.

## 2. MCP token
- Выпускается в личном кабинете: «Интеграция — Доступы к магазину».
- Доступен ролям Владельца или Управляющего.
- Значение показывается один раз.
- Срок по умолчанию — 3 месяца, максимум — 3 года.
- До пяти токенов на магазин.
- При утечке отозвать.
- MCP token отличается от API shopId/secret key.
- Не хранить в открытом репозитории, промпте, browser или cookie.
- Если блок токенов MCP отсутствует, документация предлагает проверить настройки отправки чеков: MCP не принимает данные для чеков.

## 3. Discovery — обязательно
При подключении выполнить `tools/list` и сохранить безопасный снимок:
- имя инструмента;
- description;
- input schema;
- доступность в данном магазине.

Если инструмента нет в ответе `tools/list`, операция недоступна через текущее MCP-подключение. Не вызывать инструмент по памяти.

## 4. Платёжные инструменты

### `create_payment`
Создаёт одностадийный платёж по сценарию «Умный платеж» и возвращает данные для перехода на страницу оплаты.

| Поле | Тип | Обязательность | Условие |
|---|---|---|---|
| `amount` | object | обязательно | сумма |
| `amount.value` | string | обязательно | например `"1000.00"` |
| `amount.currency` | string | обязательно | ISO-4217, например `"RUB"` |
| `description` | string | необязательно | максимум 128 символов |
| `gateway_id` | string | условно | нужен при разделении потока по субаккаунтам; можно передать через `Mcp-Param-Gateway-Id` |

Не добавлять `return_url`: он отсутствует в опубликованной схеме MCP `create_payment`.

Ответ:
- `id`;
- `status`;
- `amount.value`, `amount.currency`;
- `confirmation_url` (необязательно, если платёж ожидает подтверждения);
- `description`, `payment_method`, `created_at` (необязательные поля).

Создание платежа и подтверждение оплаты — разные этапы.

### `get_payment`
Запрос:
```json
{ "id": "PAYMENT_ID" }
```
Возвращает id, status, amount и необязательные confirmation_url, description, payment_method, created_at.

Платёж считается успешным, когда актуальный статус — `succeeded`. `canceled` не является успешной оплатой.

### `get_payments_list`
Фильтры:
- `created_at_gte`, `created_at_lte` — ISO 8601;
- `payment_method`;
- `status`;
- `limit` — 1–100, default 10;
- `next_cursor` — для следующей страницы.

Ответ: `items`, необязательный `next_cursor`. Элементы содержат id, status, amount, optional confirmation_url, description, payment_method, created_at.

Использовать для аналитики и осторожной сверки неопределённого результата. Description не является гарантированным уникальным ключом.

## 5. Возвраты
Доступны:
- `get_refund` — запрос по `id`;
- `get_refunds_list` — фильтры `created_at_gte`, `created_at_lte`, `payment_id`, `status`, `limit` 1–100, `next_cursor`.

**Создать возврат через MCP нельзя.** Возврат выполняется в личном кабинете ЮKassa или через API. Не выдумывать `create_refund`.

Если покупатель просит возврат:
- создать внутренний approval/ticket;
- показать сотруднику инструкцию;
- не говорить, что возврат отправлен;
- отдельный API adapter проектировать отдельно, с отдельной auth и подтверждением.

## 6. Счета
Доступны `create_invoice` и `get_invoice`.

`create_invoice` требует:
- `amount.value` (string);
- `amount.currency`;
- `expires_at` (ISO 8601 UTC);
- `cart` array: `description` (1–128 chars), `price.value`, `price.currency`, `quantity`;
- optional `discount_price`, `description` (max 128), conditional `gateway_id`.

Срок действия счёта — максимум 30 дней.

Ответ может содержать `id`, `status`, `amount`, `url`, `payment_details` для успешно оплаченного счёта, `description`, `expires_at` для pending.

`get_invoice` принимает `id`.

**В тестовом магазине создание и оплата счетов недоступны.** Это P2, не обязательная часть live demo.

## 7. Ограничения MCP
MCP предназначен для приёма платежей в интернете. Не поддерживаются:
- payouts;
- offline payments;
- отправка данных для чеков при создании платежа/счёта;
- сохранение способов оплаты и автоплатежи;
- двухстадийные платежи;
- безопасная сделка;
- split payments;
- партнёрская программа.

MCP позволяет читать возвраты, но не создавать их.

Если нужна функция вне MCP:
1. отдельный API adapter, спроектированный и проверенный отдельно;
2. ручной процесс сотрудника;
3. честно маркированная симуляция нефинансового процесса.

## 8. Порядок оплаты
1. Получить согласие на точные условия.
2. Backend пересчитывает сумму и проверяет цену/наличие.
3. Вызвать `create_payment`.
4. Сохранить ID и ответ.
5. Перед передачей ссылки проверить сумму и описание.
6. Передать `confirmation_url`, если он вернулся.
7. Покупатель проверяет данные и подтверждает оплату на странице ЮKassa.
8. Вызвать `get_payment`.
9. Только `succeeded` → `PAID`.

Деньги списываются после подтверждения пользователем на странице ЮKassa, а не после подтверждения Promise в интерфейсе PROMISE.OS.

## 9. Тестовый магазин
Официальный quick start подтверждает:
- тестовый магазин подходит для проверки без реальных платежей;
- можно проверить оплату банковской картой и из кошелька ЮMoney;
- создание и оплата счетов в тестовом магазине недоступны;
- перед реальными платежами нужно заменить тестовый token на token настоящего магазина, чтобы не создать тестовый платёж реальному пользователю.

Для защиты использовать тестовый магазин.

## 10. Webhook и polling
MCP server не участвует в обработке входящих уведомлений магазина. Для MVP — ручное обновление и ограниченный polling через `get_payment` с backoff. Webhook, если реализуется, — отдельная API/webhook интеграция.

## 11. Timeout и повторные вызовы
В опубликованной схеме `create_payment` нет параметра idempotency key. Не добавлять его без подтверждения `tools/list`.

Рекомендуется:
- локальный уникальный активный payment attempt на Promise;
- DB lock/transaction;
- запрет параллельного вызова;
- `OUTCOME_UNKNOWN`, если запрос отправлен, но ответ потерян;
- сверка `get_payments_list` по доступным фильтрам и описанию;
- ручная эскалация, если нельзя однозначно сопоставить платёж.

Не выполнять автоматический повтор `create_payment` при неизвестном исходе.

## 12. Маркировка событий
- `LIVE MCP`: вызов реально выполнен через MCP, инструмент обнаружен и результат сохранён.
- `LIVE APP`: внутреннее действие PROMISE.OS.
- `SIMULATED`: seed catalog, delivery simulator, mock events, ROI assumptions.
- `HUMAN`: подтверждение сотрудника/покупателя.

## 13. Чек-лист
- [ ] URL и Streamable HTTP проверены.
- [ ] Bearer token доступен только серверу.
- [ ] `tools/list` выполнен.
- [ ] `create_payment` и `get_payment` доступны.
- [ ] Схемы проверены.
- [ ] Тестовый платёж создан.
- [ ] Покупатель подтвердил оплату на странице ЮKassa.
- [ ] `get_payment` вернул `succeeded`.
- [ ] Timeout/unknown outcome обработаны.
- [ ] Тестовый token не используется в production.
- [ ] Нет заявлений о неподдерживаемых функциях.
