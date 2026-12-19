# Документация Cron Dashboard

Для первой проверки начните с [локального запуска](backend/server.md). Для установки на сервере откройте [руководство по Docker Compose](docker-compose.md). Оно описывает подключение каталога данных и переход со старой конфигурации.

## Интерфейс · `frontend/`

| Модуль | Что искать |
| --- | --- |
| [index.html](frontend/index.md) | Столбцы таблицы, пустой список и ошибка каталога |
| [dashboard.js](frontend/dashboard.md) | Start, Stop и Restart, черновики Cron, восстановление связи |
| [style.css](frontend/style.md) | Подсветка статусов и кнопок, вид на узком экране |

## Сервер · `backend/`

| Модуль | Что искать |
| --- | --- |
| [server.mjs](backend/server.md) | Запуск без Docker, переменные окружения и штатная остановка |
| [app.mjs](backend/app.md) | Как добавить скрипт, запросить список и отправить команду по HTTP |
| [watcher.mjs](backend/watcher.md) | Когда появятся новые файлы и что делать, если список не меняется |
| [updates.mjs](backend/updates.md) | Сообщения WebSocket и требования к обратному прокси |
| [app.test.mjs](backend/app.test.md) | Интеграционные тесты и ручная проверка в двух вкладках |

## Процессы и расписания · `cron/`

| Модуль | Что искать |
| --- | --- |
| [scheduler.mjs](cron/scheduler.md) | Примеры Cron, часовые пояса, пропущенные запуски и значения статусов |
| [manager.mjs](cron/manager.md) | Запуск процесса, сигналы остановки и коды выхода |
| [store.mjs](cron/store.md) | Формат `schedules.json` и последствия ошибок чтения или записи |
