# Лимиты ИИ (`ai-limits`)

Мониторинг квот и лимитов ИИ-сервисов на дисплее Usee (SDK 21, агент `1.19.0+`). Поддерживает несколько экземпляров — можно добавить сразу несколько провайдеров или аккаунтов.

## Поддерживаемые провайдеры

| Провайдер | Источник данных | Что показывает |
|---|---|---|
| **Claude** | Гибрид: `usee-limits.json` (если открыт Claude Code со statusline-мостом) → `~/.claude/.credentials.json` (`api.anthropic.com/api/oauth/usage`) + фоллбек macOS Keychain | 5ч сессия, 7д неделя, модельные лимиты (`Sonnet` и др.) |
| **Codex / ChatGPT** | `~/.codex/auth.json` → `chatgpt.com/backend-api/wham/usage` | Сессия/неделя (определяется по длительности окна), кредиты, сбросы |
| **Gemini CLI** | `~/.gemini/oauth_creds.json` → `cloudcode-pa.googleapis.com` | Квоты по моделям Gemini (с фильтром модели) |
| **Antigravity** | Локальный или WSL `agy --print /usage --output-format json` (`AGY_CLI_DISABLE_AUTO_UPDATE=true`, выбор режима и дистрибутива WSL) | Пулы квот (Gemini, Claude/GPT) |
| **OpenRouter** | API-ключ → `openrouter.ai/api/v1/key` | Лимит ключа + траты за день / неделю / месяц / всего |
| **OpenCode** | API-ключ → Go (`5ч`/`7д`/`30д`), Console budgets, Zen balance | Окна Go, бюджеты и баланс |
| **MiniMax** | API-ключ → `platform.minimax.io` Coding Plan | Дневной и недельный интервалы |
| **CodexBar** | Локальный `http://127.0.0.1:<port>/usage` (`codexbar serve`) | Любой настроенный провайдер CodexBar (Cursor, Copilot, DeepSeek и др.) |

## Карточки и жесты

Для каждого добавленного провайдера (экземпляра) доступны 3 карточки:
- **`summary`** (`meters`, `M`/`H`/`L`) — сводка до 4 баров с временем до сброса в заголовке (видно на приборе 4.x).
- **`primary`** (`progress`, `S`/`M`/`W`/`H`) — главное окно с нативным обратным отсчётом `eta` (встаёт в малые слоты `S` и `W`).
- **`secondary`** (`progress`, `S`/`M`/`W`/`H`) — второе процентное окно (например, недельный лимит).

Жесты по умолчанию: **тап** — принудительное обновление (`actions.refresh`, cooldown 30 с), **удержание** — раскрыть во весь экран (`@full`).

## Сущности и уведомления

На шину значений (для условий сцен и экспорта в Home Assistant) публикуются:
`primary_pct`, `secondary_pct`, `primary_reset_min`, `secondary_reset_min`, `state` (`ok` / `warn` / `crit` / `auth` / `rate_limit` / `error`). Для второго и последующих экземпляров добавляется префикс `i<N>_`.

## Безопасность и экономия запросов

- Файлы учётных данных читаются строго в режиме **только чтение** (`ctx.files.read(..., { whole: true })`). Плагин не перезаписывает refresh-токены Claude Code и Gemini CLI.
- Сетевые запросы идут раз в `apiIntervalMin` минут (по умолчанию 10 мин), дедуплицируются, уважают `Retry-After` + circuit breaker при `429` и автоматически пропускаются, если ни одна карточка экземпляра не размещена на сценах и сущности не подписаны.
- Последний успешный снимок кэшируется в `ctx.storage`: обратный отсчёт сброса и обнуление процента после `resetAt` работают локально даже при временном `429` или перезапуске агента.
