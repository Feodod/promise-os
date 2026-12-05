# Отчёт о проверках — 5 декабря 2026

Команды: `npm test` (Vitest 5), `npm run typecheck`, `npm run lint`, `npm run build`.

## Итог

| Проверка | Результат |
|---|---|
| Unit-тесты (7 файлов) | **PASS**: деньги, машина состояний, Policy Engine, аналитика/ROI, безопасность, импорт каталога, время |
| Интеграционные тесты (4 файла, фейковый MCP-сервер в памяти + MOCK LLM) | **PASS** |
| Всего | **116 / 116 PASS** |
| TypeScript (`tsc --noEmit`) | **PASS** |
| ESLint | **PASS** (0 ошибок) |
| `next build` | **PASS** |
| Ручная проверка в браузере (MOCK LLM, без токена MCP): AI-чат → Promise → согласие → демо-заказ → задержка +450 ₽ → авто-спасение; обычный магазин → корзина → доставка → Promise; Mission Control, мастер подключения, аналитика | **PASS** |
| Живой вызов MCP ЮKassa (`create_payment` → оплата → `get_payment`) | **NOT RUN — MISSING TOKEN** (`YOOKASSA_MCP_TOKEN` не задан) |
| Живая языковая модель | **NOT RUN — MISSING LLM KEY** (провайдер не настроен; проверено только с MOCK) |
| Служба доставки | **SIMULATED** (реальной интеграции нет по замыслу) |
| E2E Playwright | **NOT RUN** (не написаны) |

## Интеграционные сценарии

| # | Сценарий | Результат |
|---|---|---|
| I1 | Намерение → варианты → Promise → согласие → `create_payment` (сумма, описание с кодом, чек, **без** `return_url` и ключа идемпотентности) → `succeeded` → PAID → мониторинг; разбор `structuredContent` и JSON-текста; лимит частоты `get_payment` | PASS |
| I2 | Без `succeeded` нет PAID: pending, waiting_for_capture, canceled, ошибка `get_payment`, отказ провайдера, мгновенный `canceled` | PASS |
| I3 | Двойной клик: ровно один `create_payment`, второй вызов получает `reused: true` | PASS |
| I4 | Таймаут `create_payment` → OUTCOME_UNKNOWN, повтор не отправляется, сверка через `get_payments_list` (1 совпадение → привязка, 2 → ручная сверка), нераспознанный ответ | PASS |
| I5 | Несовпадение суммы в `create_payment` / `get_payment` → MISMATCH, сотрудник, не PAID | PASS |
| I6 | Изменение цены после показа или после согласия → TERMS_CHANGED, новая версия; без контакта для чека отказ | PASS |
| I7 | Задержка: 450 ₽ → авто-спасение; 650 ₽ → сотрудник; бюджет накопительный; STAFF_ALWAYS; отказ сотрудника + опоздание → FAILED | PASS |
| I8 | Возвраты: только после одобрения; превышение суммы; частичные; учёт `get_refunds_list`; без `create_refund` → MANUAL | PASS |
| I9 | Нет `create_payment` в tools/list → 409 LIVE_CHECKOUT_UNAVAILABLE; демо-заказ никогда не PAID | PASS |
| I10 | В трассах MCP нет токена и email покупателя, даже если провайдер их вернул; токен магазина хранится зашифрованным | PASS |
| I11 | Второй магазин (пекарня): свой каталог, нет токена → нет live-оплаты; аллергия на орехи; изоляция данных магазинов | PASS |

## Найдено и исправлено тестами

1. Параллельный двойной клик получал 409 вместо `reused: true`. Деньги не были под угрозой: второй `create_payment` не отправлялся.
2. Если `create_payment` сразу возвращал `canceled`, Promise застревал в PAYMENT_PENDING. Теперь он возвращается в APPROVED.
3. Policy Engine падал на некорректной ETA при заданном сроке. Теперь возвращает REJECT.
