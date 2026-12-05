# 06. Test Plan — PROMISE.OS

## Цели
Проверить intent parsing, отсутствие выдуманных товаров/цен, корректность Promise и согласия, live MCP payment flow, отсутствие ложного PAID, защиту от повторного платежа, границы автономности, tenant isolation, честную аналитику и отсутствие утечки секретов.

## Unit tests

| ID | Проверка | Ожидаемый результат |
|---|---|---|
| U01 | Валидный BuyerIntent | Schema проходит |
| U02 | Неизвестное поле/неверный тип | Zod отвергает |
| U03 | Не хватает критичных данных | missingInformation заполнен |
| U04 | Модель предлагает SKU вне каталога | Предложение отклонено |
| U05 | Модель меняет цену | Используется цена каталога |
| U06 | Деньги в minor units | Нет float ошибок |
| U07 | Сумма выше бюджета | Нельзя отправить на approval |
| U08 | Условия изменились после approval | Нужно новое согласие |
| U09 | ETA в срок, cost <= limit | Policy pass |
| U10 | ETA позже дедлайна | Policy reject/escalate |
| U11 | Cost > rescue budget | Human approval |
| U12 | Action not allowed | Policy reject |
| U13 | Только ETA без delivered event | Не FULFILLED |
| U14 | Подтверждённый delivered event | FULFILLED при допустимом состоянии |
| U15 | Tenant A запрашивает Promise B | Доступ запрещён |

## Integration tests

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| I01 | MCP connection | Соединение или понятная ошибка |
| I02 | `tools/list` | Схемы инструментов получены |
| I03 | Нет `create_payment` | Live checkout отключён |
| I04 | Нет `get_payment` | Нельзя автоматически подтвердить PAID |
| I05 | `create_payment` | Тестовый payment ID создан |
| I06 | `get_payment` pending | Promise остаётся PAYMENT_PENDING |
| I07 | `get_payment` succeeded | Promise переходит в PAID |
| I08 | `get_payment` canceled | Promise не PAID |
| I09 | MCP timeout | Нет ложного статуса |
| I10 | Timeout после отправки | OUTCOME_UNKNOWN, без слепого повтора |
| I11 | Два параллельных create | Один активный payment attempt |
| I12 | `get_payments_list` | Корректная пагинация, если доступно |
| I13 | `get_refunds_list` | Только чтение, если доступно |
| I14 | `create_invoice` в тестовом магазине | Ожидаемая недоступность; не P0 |
| I15 | Secret redaction | Token не попадает в логи |

## E2E tests

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| E01 | AI flow от запроса до Promise | Promise Card с проверенными данными |
| E02 | Baseline flow | Тот же каталог и расчёт |
| E03 | Покупатель не подтвердил условия | Payment не создаётся |
| E04 | Покупатель подтвердил | Payment intent создаётся |
| E05 | Live test payment | Ссылка и ID отображаются |
| E06 | Проверка после оплаты | PAID только после succeeded |
| E07 | Delivery risk | Promise AT_RISK |
| E08 | Доплата 450, лимит 500 | Policy разрешает simulated action |
| E09 | Доплата 650, лимит 500 | Требуется сотрудник |
| E10 | Другой tenant | Другой каталог и policy |
| E11 | Baseline vs AI analytics | События и timestamps записаны |
| E12 | Mobile layout | Нет горизонтального скролла основного buyer flow |

## Live MCP smoke checklist
Выполнять только с тестовым магазином и локально настроенным token:
- [ ] `tools/list` вернул `create_payment`.
- [ ] `tools/list` вернул `get_payment`.
- [ ] Выбран тестовый tenant и тестовый режим.
- [ ] Сумма и описание показаны до перехода.
- [ ] `create_payment` вернул ID.
- [ ] Пользователь завершил тестовую оплату на странице ЮKassa.
- [ ] `get_payment` вернул `succeeded`.
- [ ] В базе сохранён original provider status.
- [ ] В UI показан `LIVE MCP`.
- [ ] Секрет не попал в логи.

## Критерии приёмки
P0 готов, если:
1. baseline и AI mode используют один каталог;
2. AI mode использует реальный LLM при наличии ключа;
3. товар и цена берутся из каталога;
4. Promise требует согласия;
5. тестовый платёж создаётся через MCP;
6. `get_payment` проверяет статус;
7. нет ложного PAID;
8. повторное нажатие не создаёт второй активный платёж;
9. recovery policy работает на позитивном и негативном кейсе;
10. второй tenant меняет конфигурацию;
11. lint/typecheck/tests/build завершены.

Если ключ LLM или MCP отсутствует, соответствующий тест помечается `NOT RUN — MISSING SECRET`, не PASS.
