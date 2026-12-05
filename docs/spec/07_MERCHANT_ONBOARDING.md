# 07. Merchant Onboarding — повторное подключение магазина

## Цель
Доказать требование трека №2: другой клиент ЮKassa после первоначальной настройки подключает свой магазин и использует готовое решение без разработки собственного агента.

## Tenant config
- business profile;
- timezone/currency;
- catalog source;
- policy;
- fulfillment adapter;
- MCP integration reference;
- feature flags.

Все tenant-owned данные изолируются на сервере.

## Wizard

### Шаг 1. Профиль
Название, slug, тип бизнеса, timezone, currency.

### Шаг 2. Каталог
CSV/JSON upload:
- SKU;
- name;
- description;
- category;
- price;
- currency;
- stock;
- attributes;
- active flag.

Импорт валидируется. Невалидные строки выводятся отдельно; частичный импорт не должен молча терять строки.

### Шаг 3. Политика
- rescue budget в minor units;
- разрешённые действия;
- требуется ли согласие покупателя для изменения товара/цены;
- кто подтверждает recovery;
- ограничения по срокам и условиям.

### Шаг 4. MCP ЮKassa
- ввести/подключить token в защищённом серверном хранилище;
- не возвращать token в браузер после сохранения;
- проверить URL и auth;
- вызвать `tools/list`;
- показать реально доступные инструменты;
- включить live checkout только если доступны `create_payment` и `get_payment`.

### Шаг 5. Проверка
Каталог доступен, политика валидна, Promise создаётся, MCP health healthy (если token настроен), payment tools discovered.

## Demo tenants

### Florist Demo
- категория: цветы;
- SKU: `bouquet-classic`;
- цена: 3 500 ₽;
- deadline: 18:00;
- rescue budget: 500 ₽;
- разрешено `replace_delivery_provider`;
- альтернативный вариант: ETA 17:45, +450 ₽.

### Bakery Demo
- категория: торты;
- SKU: `cake-chocolate`;
- цена: 2 400 ₽;
- rescue budget: 300 ₽;
- не обещать отсутствие аллергенов без подтверждённых атрибутов/подтверждения магазина.

Все значения — seed data.

## Tenant vs gateway_id
Новый магазин — отдельный merchant context и собственный MCP token. `gateway_id`/`Mcp-Param-Gateway-Id` используется для разделения потоков по субаккаунтам внутри одного магазина, если это настроено. Это не универсальная замена tenant credentials.

## Безопасность credentials
- MCP token не должен попадать в client-side state, localStorage, browser, prompt или logs.
- Для MVP допустим один серверный token из `.env` для одного live test tenant.
- В production token per merchant хранить в secret manager или зашифрованном хранилище.
- Не показывать полный token после сохранения.
- При отзыве/истечении токена отключить live tools и показать `REAUTH_REQUIRED`.

## Демонстрация универсальности
1. Открыть Florist Demo.
2. Показать каталог и policy.
3. Переключить Bakery Demo.
4. Показать другой каталог и policy.
5. Запустить одинаковый agent flow.
6. Показать, что ядро не менялось.

Если у Bakery нет собственного MCP token, показать `SIMULATED / NO LIVE PAYMENT`.
