# AgentDeck — Спецификация мобильного UI в стиле Kimi / Claude

Статус: дизайн-спецификация для Android-разработчика (v1).  
Язык интерфейса: **русский**. Тема по умолчанию: **тёмная (minimal dark Kimi/Claude)**.  
Область: полная замена текущего плоского технического списка чатов (`docs/screenshots/chats-list.png`, `UnifiedChatScreens.kt`) и нижней панели вкладок (`DeckTabs`) на drawer-first интерфейс уровня Kimi / Claude / DeepSeek Harness.

---

## 1. Цели редизайна и разбор текущих проблем

По текущим скриншотам (`docs/screenshots/chats-list.png`, `chats-dsh-history.png`, `chats-antigravity.png`, `chats-codex.png`) и коду (`MainActivity.kt`, `UnifiedChatScreens.kt`, `ChatScreens.kt`) зафиксированы следующие проблемы:

1. **Светлая дефолтная Material 3 тема** — фиолетовые пузыри и белые экраны вместо спокойного тёмного минималистичного интерфейса.
2. **Плоский технический список** — в каждой строке торчат полные пути (`/home/user/projects/my-backend · deepseek-f...`), длинные сырые превью и технические хостнеймы (`DeepSeek Harness · my-laptop.local`).
3. **Шум из сабагентов и тестовых сессий** — по фактическому срезу `~/.dsh/storages/session_projcache/sessions/*.json` из 95 сессий 60 являются сабагентами (`rows.subagent.val.identity != null`), ещё ~12 — e2e/smoke-тестами (`Reply with exactly: OK`, `cwd` в `/var/folders/.../T/agentdeck-chats-*` или `agentdeck-e2e-workspace`).
4. **Перегруженный экран чата** — сверху стопка из 2–3 чипов (`Модель`, `Глубина рассуждения`, `Режим`) съедает высоту экрана; ответы ассистента завёрнуты в гигантскую фиолетовую карточку; Markdown (`##`, `` `code` ``, `[file](file:///...)`) отображается сырым текстом.
5. **Лишний bottom bar** — `DeckTabs` (`Чаты` / `Компьютеры` / `Настройки`) отнимает ~80 dp и ломает привычную мобильную модель Kimi / Claude, где главный экран — чат, а навигация и история живут в левом drawer.

### Требования пользователя (acceptance baseline)
- Визуальный язык и структура **Kimi / DeepSeek Harness**: минималистичный тёмный дизайн, левый drawer с профилем пользователя, пунктами меню, секцией **«Проекты»** (папки) и **«История чатов»**, сгруппированной по папкам проектов, крупным скруглённым поиском.
- **Нет плоских технических строк** — чаты сгруппированы по проектам/папкам (`my-backend`, `web-app`, `mobile-app` и т.д.).
- **Нет сабагентов и тестовых/пустых чатов** в видимом списке.
- **Переключатель приложений (App Switcher)**: `DeepSeek Harness`, `Antigravity`, `Codex` (без нагромождения хостнейма на чипах).
- **Выбор агента и модели** — чип выбора модели прямо на экране чата + выбор агента/проекта/модели в `NewChatSheet`.
- **Продолжение любого чата** — тап по любому чату в любой папке открывает полную историю и сразу позволяет отправлять `session/prompt` (или аккуратно показывает read-only баннер, если сессия занята на десктопе).

---

## 2. Информационная архитектура и структура экранов

### 2.1 Навигационная модель (Drawer-first)

Нижний `NavigationBar` (`DeckTabs`) **удаляется**. После авторизации корневым контейнером маршрута `"chats"` становится `KimiDeckShell` на базе `ModalNavigationDrawer`:

- **Основная поверхность (Content)**: `ChatCanvasScreen` — либо активный `ChatRoom`, либо чистый экран нового чата (Draft) с выбранным агентом и последним проектом.
- **Левый Drawer (`KimiDrawer`)**: открывается свайпом от левого края или по иконке `☰` в левом верхнем углу экрана чата.
- **Вторичные экраны** (открываются из меню drawer и возвращаются кнопкой `‹` назад в `KimiDeckShell`):
  - `hosts` — «Компьютеры» (`HostsScreen`)
  - `host/{host}` — «Агенты хоста» (`AgentsScreen`)
  - `web/{host}/{agent}` — «Полный интерфейс» (`WebScreen`, WebView для DSH / Antigravity)
  - `acp/{host}/{agent}` и `task/{host}/{agent}` — сохраняются для non-chat / exec агентов из `AgentsScreen`
  - `settings` — «Настройки» (`SettingsScreen`)

**Поведение при холодном старте (после входа):**
- Приложение открывается на `ChatCanvasScreen` в состоянии **Draft («Новый чат»)** с активным сохранённым агентом (`selectedChatAgent`).
- На пустом Draft-экране отображаются компактное приветствие с логотипом выбранного агента и 3 быстрые карточки **«Недавние чаты»** — пользователь может сразу написать новый запрос **или** в 1 тап продолжить последний чат, **или** свайпнуть вправо в `KimiDrawer`.
- При переключении агента внутри drawer сам drawer **остаётся открытым** — обновляются секции «Проекты» и «История чатов», чтобы пользователь сразу выбрал чат или нажал «Новый чат».

---

### 2.2 Левый Drawer (`KimiDrawer`)

Ширина: `min(screenWidth * 0.86f, 340.dp)`, правые углы скруглены (`topEnd = 20.dp, bottomEnd = 20.dp`), фон `#141416`, правая граница `1.dp #23252C`.

```text
+-----------------------------------+
| [АП] Алексей                (⚙)   |  <- Профиль (pinned top)
|      ● MacBook Pro · В сети       |     (если >1 хоста: кликабельный dropdown ▾)
+-----------------------------------+
|  🔍  Поиск чатов и проектов…   ×  |  <- Крупный скруглённый поиск (44dp, R=22dp)
+-----------------------------------+
| [ ● Harness | AGY | Codex ]       |  <- App Switcher (3-сегментная капсула)
+-----------------------------------+
|  ✎  Новый чат                  +  |  <- Основные пункты меню
|  ◫  Полный интерфейс              |     (только если capabilities.webUi)
|  🖥  Компьютеры              1/1  |
+-----------------------------------+
|  ПРОЕКТЫ                       +  |  <- Секция «Проекты» (фильтр-папки)
|  📁 my-backend                 9  |
|  📁 web-app             3  |
|  📁 mobile-deck                2  |
|  📁 scanner-service            1  |
|  ▾ Показать все проекты (6)       |     (сворачивается, если > 4 проектов)
+-----------------------------------+
|  ИСТОРИЯ ЧАТОВ                 ↻  |  <- Сгруппирована под папками проектов
|                                   |
|  ▾ 📁 my-backend               9  |  <- Раскрытая папка проекта
|      Установка плагинов       3м  |     (активный чат подсвечен капсулой)
|      Экспертные модели для…  26м  |
|      Настройка RAG-индекса    2ч  |
|                                   |
|  ▾ 📁 mobile-deck              2  |
|      Android-приложение дл…  14м  |
|      Редизайн списка чатов   вчр  |
|                                   |
|  ▸ 📁 web-app           3  |  <- Свёрнутая папка
|  ▸ 💬 Общие                    2  |  <- Чаты без проекта / home dir
+-----------------------------------+
|  ● Переподключение…    [Повторить]|  <- Pinned footer (виден ТОЛЬКО при ошибке/офлайне)
+-----------------------------------+
```

#### Блоки Drawer сверху вниз:

1. **Профиль пользователя (`DrawerProfileHeader`)** — закреплён сверху:
   - Круглый аватар `36.dp` (`#24262E`, обводка `1.dp #323540`) с инициалами (первые буквы `displayName` или первые 2 буквы `email`).
   - Строка 1: `user.displayName.ifBlank { user.email.substringBefore("@") }` (`15.sp Medium #F3F4F6`, 1 строка, ellipsis).
   - Строка 2: индикатор-точка `6.dp` (`#34D399` online / `#FBBF24` reconnecting / `#6E727E` offline) + очищенное имя активного хоста (`my-laptop.local` → `My Laptop`) + статус (`В сети` / `Не в сети`). Если подключено `> 1` хоста, вся строка 2 работает как компактный селектор хоста (`▾`), открывая `DropdownMenu` хостов.
   - Справа: `IconButton` шестерёнки (`48.dp` touch target) → закрывает drawer и открывает `settings`.

2. **Крупный скруглённый поиск (`DrawerSearchPill`)** — закреплён под профилем:
   - Высота `44.dp`, форма `RoundedCornerShape(22.dp)`, фон `#1C1D22`, обводка `1.dp #2A2C35` (в фокусе `#4D6BFE` с alpha `0.65f`).
   - Слева: иконка `Search` (`18.dp #8B909E`).
   - Поле: `BasicTextField`, `14.5.sp #F3F4F6`, плейсхолдер `Поиск чатов и проектов…` (`#6E727E`), `singleLine = true`, `ImeAction.Search`.
   - Справа: иконка `Close` (`16.dp`) при непустом запросе.
   - Поиск фильтрует одновременно по `chat.displayTitle`, `project.displayName` и (с пониженным приоритетом) по `chat.preview`. При непустом запросе все папки с совпадениями автоматически раскрываются.

3. **Переключатель приложений (`AppSwitcher`)**:
   - Единая тёмная капсула (`#191A1F`, `RoundedCornerShape(14.dp)`, внутренний отступ `3.dp`, обводка `1.dp #262830`).
   - Фиксированный порядок встроенных агентов активного хоста:
     1. **DeepSeek Harness** (`id == "dsh"`) → короткий лейбл `Harness`, акцент `#4D6BFE`.
     2. **Antigravity** (`id == "antigravity"`) → короткий лейбл `Antigravity` (на узких экранах `< 360dp`: `AGY`), акцент `#38BDF8`.
     3. **Codex** (`id == "codex"`) → короткий лейбл `Codex`, акцент `#A78BFA`.
   - Если на хосте обнаружены дополнительные кастомные chat-агенты (`> 3` всего), компонент переключается в горизонтальную прокручиваемую ленту (`LazyRow`) тех же сегментов.
   - **Активный сегмент**: фон `#282A33`, обводка `1.dp #3A3D4B`, текст `#FFFFFF` (`12.5.sp SemiBold`), цветная точка-индикатор `6.dp` (цвет бренда при `online`, пульсирующий янтарный при `reconnecting`).
   - **Неактивный сегмент**: прозрачный фон, текст `#8B909E` (`12.5.sp Medium`), тап вызывает `vm.select(agent.key)`.
   - Если один из трёх основных агентов не установлен на хосте — его сегмент не отображается (не показываем мёртвые табы).

4. **Пункты меню (`DrawerMenuSection`)** — компактные строки высотой `40.dp`, `RoundedCornerShape(10.dp)`:
   - **«Новый чат»** — иконка `EditSquare` / `Create`, справа тонкая кнопка `+`. Тап открывает `NewChatSheet` (с предвыбранным текущим проектом, если активен фильтр проекта).
   - **«Полный интерфейс»** — иконка `OpenInBrowser` / `Language`, видна если `state.agent?.agent?.capabilities?.webUi == true`. Тап закрывает drawer и открывает `WebScreen`.
   - **«Компьютеры»** — иконка `Computer` / `Dns`, справа бейдж `onlineCount/totalCount` (например, `1/1` зелёным текстом `#34D399`). Тап закрывает drawer и открывает `HostsScreen`.

5. **Секция «Проекты» (`ProjectsSection`)** — внутри общего `LazyColumn` drawer'а:
   - Заголовок: `ПРОЕКТЫ` (`11.sp SemiBold`, `letterSpacing = 0.8.sp`, `#727684`) + справа кнопка `+` (открывает `NewChatSheet` с фокусом на выбор папки).
   - Показывает реальные рабочие папки (исключая `«Общие»`, если есть хотя бы один настоящий проект; `«Общие»` остаётся в «Истории чатов»).
   - По умолчанию видимы до **4** самых свежих проектов; если проектов больше — строка `Показать ещё (N)` раскрывает полный список.
   - Каждая строка проекта (`40.dp`, `RoundedCornerShape(10.dp)`):
     - Иконка папки (`18.dp`, `#8B909E`, при выборе — акцент активного агента).
     - Имя проекта (`my-backend`, `14.sp Medium #E6E8EE`, 1 строка).
     - Справа: количество чатов (`12.sp #6E727E`) и (при наведении/выборе) компактная иконка `+` для старта чата прямо в этой папке.
   - **Поведение по тапу**: включает/выключает фильтр `selectedProjectKey`. Когда проект выбран:
     - Строка проекта подсвечивается (`#23252E` + левый `2.5.dp` акцентный штрих).
     - В секции «История чатов» показывается только этот проект (раскрытый полностью, с чипом `× Сбросить фильтр` в заголовке и временными разделителями `Сегодня` / `Вчера` / `Ранее`, если чатов `> 6`).

6. **Секция «История чатов» (`GroupedChatHistorySection`)** — в том же `LazyColumn`:
   - Заголовок: `ИСТОРИЯ ЧАТОВ` (`11.sp SemiBold`, `letterSpacing = 0.8.sp`, `#727684`) + справа компактная кнопка обновления `↻` (`28.dp`, крутится при `state.busy`).
   - Чаты **всегда сгруппированы под заголовками папок проектов**:
     - Заголовок группы (`36.dp`): шеврон `▾`/`▸` (`16.dp #727684`), мини-иконка папки (`15.dp`) или чата для `«Общие»`, название проекта (`13.sp SemiBold #B4B8C5`), счётчик справа (`11.5.sp #646875`) + мини-кнопка `+` (новый чат именно в этом проекте).
     - Элемент чата внутри раскрытой группы (`42.dp`, левый внутренний отступ `22.dp` для визуальной вложенности под папкой, `RoundedCornerShape(10.dp)`):
       - Строка 1 (единственная строка — минимализм Kimi): `chat.cleanTitle` (`14.sp Regular #DDE0E8`, активный чат — `Medium #FFFFFF`, `maxLines = 1`, `TextOverflow.Ellipsis`) + справа компактное время (`3м`, `14м`, `2ч`, `вчр`, `06.12`, `11.sp #646875`).
       - Никаких `/Users/...`, никаких превью на 2 строки, никаких горизонтальных `HorizontalDivider` между каждым чатом.
       - Активный открытый чат (`chat.id == state.room?.chatId`): фон `#23252E`, слева вертикальный индикатор `3.dp × 18.dp` цвета активного агента.
       - При непустом поисковом запросе: если совпадение нашлось в `preview` (не в заголовке), под заголовком появляется 1-строчный сниппет `12.sp #8B909E`.

---

### 2.3 Экран чата (`ChatCanvasScreen`)

Основной экран приложения, занимает 100% экрана (edge-to-edge).

```text
+------------------------------------------+
|  ☰     [ ● DeepSeek V4.1 Flash ▾ ]   ✎ ⋮ |  <- Top Bar (56dp, #0F1012)
|  📁 my-backend · Установка плагинов      |  <- Тонкая строка контекста (24dp, опц.)
+------------------------------------------+
|  [⚠ Только чтение · Открыть Web UI]      |  <- Только если room.readOnly == true
+------------------------------------------+
|                                          |
|                  +--------------------+  |
|                  | Проверь конфиг и   |  |  <- Сообщение пользователя:
|                  | обнови инструкцию  |  |     справа, #23252D, max 84% ширины
|                  +--------------------+  |
|                                          |
|  ✦ Размышления (4 сек) ▸                 |  <- Thinking: свёрнут по умолчанию
|                                          |
|  ┌────────────────────────────────────┐  |
|  │ ✓ Чтение GIGACHAT-SETUP.md       ▸ │  |  <- Tool Call: компактный аккордеон
|  └────────────────────────────────────┘  |
|                                          |
|  Документация — v1.11                    |  <- Ответ ассистента: БЕЗ карточки,
|                                          |     на всю ширину холста, чистый Markdown
|  Добавлен подраздел «headroom компакции» |
|  с формулой `W - O - headroom > 0`.      |
|                                          |
|  ┌────────────────────────────────────┐  |
|  │ json                    [Копировать]│  |  <- Fenced code block (#16181D)
|  │ { "contextWindow": 131072 }        │  |
|  └────────────────────────────────────┘  |
|                                          |
|  Связанные файлы: [GIGACHAT-SETUP.md]    |  <- Очищенный чип вместо сырого пути
|                                          |
|                                     (↓)  |  <- Scroll-to-bottom FAB (если прокручено вверх)
+------------------------------------------+
|  ╭────────────────────────────────────╮  |
|  │ Спросите агента…                   │  |  <- Простой Kimi Composer (R=24dp, #1A1B20)
|  │                                    │  |
|  │ [📁 my-backend ▾] [High ▾]    (↑)  │  |  <- Слева контекст/effort, справа Send / Stop (■)
|  ╰────────────────────────────────────╯  |
+------------------------------------------+
```

#### Элементы экрана чата:

1. **Top Bar (`ChatTopBar`, `56.dp`, `#0F1012`)**:
   - **Слева**: `IconButton` меню (`☰` / `Menu` или sidebar-иконка, `48.dp`). Если есть активный approval или разрыв соединения — маленькая точка `7.dp` (`#F59E0B`).
   - **По центру**: **Чип выбора модели (`ModelSelectorChip`)** — ключевой элемент Kimi/Claude:
     - Капсула `height = 34.dp`, `RoundedCornerShape(17.dp)`, фон `#1A1B20`, обводка `1.dp #2B2E38`, `padding(horizontal = 12.dp)`.
     - Содержимое: цветная точка бренда агента (`7.dp`) + сокращённое название текущей модели (`13.5.sp Medium #F3F4F6`, `maxLines = 1`) + шеврон `▾` (`16.dp #8B909E`).
     - Примеры подписей: `DeepSeek V4.1 Flash`, `Gemini 4 Neon`, `Codex · GPT-5` (если модель неизвестна — имя агента, например `Harness`).
     - Тап открывает `ModelAndOptionsSheet` (§2.5).
   - **Справа**:
     - Иконка «Новый чат» (`EditSquare` / `AddComment`, `44.dp`) — открывает `NewChatSheet` (или мгновенно переводит в Draft при нахождении в старом чате).
     - Иконка `MoreVert` (`⋮`, `40.dp`) → тёмное `DropdownMenu`:
       - `О чате` (модалка/sheet с полным названием, проектом, путём `cwd`, моделью, `chatId` + кнопкой копирования ID)
       - `Полный интерфейс` (если `capabilities.webUi`)
       - `Обновить историю` (`vm.refresh()`)

2. **Тонкая строка контекста (`ChatContextStrip`, `24.dp`)**:
   - Показывается только когда открыт существующий `ChatRoom` (скрывается на Draft-экране):
   - Центрированная или выровненная влево строка `12.sp #787D8C`: `📁 my-backend · Установка плагинов` (`maxLines = 1`, ellipsis).
   - При тапе — открывает диалог «О чате».

3. **Статусные баннеры (условные, компактные)**:
   - **Read-only (`room.readOnly`)**: карточка `RoundedCornerShape(12.dp)`, фон `#241E14`, обводка `1.dp #4D3D1E`, текст `#F2C97D` (`12.5.sp`), справа компактная кнопка `Web UI` (если `capabilities.webUi`).
   - **Офлайн / переподключение / ошибка**: тонкая полоска (`#231719` при ошибке, `#1E1D17` при переподключении) с понятным русским текстом и `TextButton("Повторить")`.
   - **Индикатор загрузки**: тонкая `2.dp` `LinearProgressIndicator` без трека (track transparent, color = акцент агента) прямо под `ChatTopBar` во время `state.busy` или `!state.online`.

4. **Лента сообщений (`LazyColumn`, `reverseLayout = true`)**:
   - Сохраняется существующий приём `reverseLayout = true` с якорным `item(key = "footer")` — это гарантирует плавный автоскролл без скачков при стриминге.
   - **Сообщение пользователя (`UserMessageBubble`)**:
     - Выровнено по правому краю, `widthIn(max = screenWidth * 0.84f)`.
     - Фон `#23252D`, обводка `1.dp #2F323E`, форма `RoundedCornerShape(18.dp, 18.dp, 6.dp, 18.dp)`, отступы `14.dp H / 10.dp V`.
     - Текст `#F3F4F6`, `15.5.sp`, `lineHeight = 22.sp`. Без заголовка «Вы».
   - **Ответ ассистента (`AssistantMessageBlock`)**:
     - Выровнен по левому краю на всю ширину (`padding(horizontal = 16.dp)`), **без фона и рамки** (прямо на `#0F1012`), как в Kimi и Claude.
     - Текст `#E8EAF0`, `15.5.sp`, `lineHeight = 24.sp`, внутри `SelectionContainer`.
     - **Лёгкий Markdown-рендерер (`MarkdownMessage`)** (собственный легковесный парсер на `AnnotatedString` + блоки, без тяжёлых WebView):
       - Заголовки `#`, `##`, `###` → `18.sp / 16.5.sp / 15.5.sp SemiBold #FFFFFF` с вертикальным воздухом.
       - **Жирный**, *курсив*, ~~зачёркнутый~~.
       - Инлайн-код `` `code` `` → `FontFamily.Monospace`, `13.5.sp`, фон `#1E2028`, цвет `#E2E8F0`.
       - Блоки кода ` ```lang ... ``` ` → тёмная карточка `#16181D`, обводка `1.dp #262933`, `RoundedCornerShape(12.dp)`, шапка с языком (`11.sp #787D8C`) и кнопкой `Копировать`, горизонтальный скролл моноширинного кода (`13.sp`, `lineHeight = 19.sp`).
       - Списки (`- `, `* `, `1. `) → аккуратный висячий отступ.
       - Ссылки `[label](file:///...)` и `[label](https://...)` → вместо сырой 120-символьной строки отображается чистый акцентный текст `label` (для `https://` — открывает браузер; для `file://` — показывает имя файла чипом и копирует путь по тапу).
   - **Блок рассуждений (`ThinkingAccordion`, `role == "thinking"`)**:
     - По умолчанию **свёрнут**: компактная капсула `#16171C` (`RoundedCornerShape(10.dp)`, `padding(horizontal = 10.dp, vertical = 7.dp)`): иконка `✦` + `Размышления` (или `Думает…` во время активного стриминга) + `▸`.
     - В раскрытом виде: слева вертикальная линия `2.dp #363A47`, текст `13.5.sp #9BA0AE`, `lineHeight = 20.sp`.
   - **Карточка инструмента (`ToolCallAccordion`, `ChatItem.Tool`)**:
     - Свёрнутая строка (`RoundedCornerShape(12.dp)`, `#16171C`, обводка `1.dp #252831`, `padding(horizontal = 12.dp, vertical = 9.dp)`):
       - Статус-иконка `16.dp`: `CircularProgressIndicator(strokeWidth = 1.8.dp)` для `running`/`in_progress`/`pending`, зелёная галочка `#34D399` для `completed`, красный крестик `#F87171` для `failed`, серая иконка для `cancelled`.
       - Заголовок `item.title` (`13.sp Medium #D5D8E2`, `maxLines = 1`, ellipsis).
       - Справа: шеврон `▸`/`▾` (если `item.detail.isNotBlank()`).
     - В раскрытом виде: разделитель `0.5.dp #252831` + блок моноширинного текста `12.sp #9FA5B5` с `maxHeight = 240.dp` (внутренний вертикальный скролл) и кнопкой `Копировать`.
   - **Карточка плана (`PlanCard`, `ChatItem.Plan`)**:
     - `#16171C`, обводка `1.dp #252831`, `RoundedCornerShape(12.dp)`, заголовок `План` + список шагов с цветными статус-иконками.
   - **Пустой Draft-экран (`DraftEmptyCanvas`)**:
     - По центру экрана: эмблема выбранного агента (`40.dp`), заголовок `Чем помочь?` (`22.sp SemiBold #F3F4F6`), подзаголовок `📁 my-backend · DeepSeek Harness` (`13.sp #787D8C`).
     - Ниже — компактный блок `Недавние` (до 3 последних реальных чатов текущего агента в виде тёмных строк `#16171C`, `RoundedCornerShape(12.dp)`), чтобы можно было продолжить работу без открытия drawer.

5. **Простой Composer (`KimiComposer`)** — закреплён внизу с `.imePadding().navigationBarsPadding()`:
   - Внешние отступы: `horizontal = 12.dp, vertical = 8.dp`.
   - Контейнер: `Surface`, `RoundedCornerShape(24.dp)`, фон `#1A1B20`, обводка `1.dp #2B2E38` (при фокусе поля — `#454A5C`).
   - **Верхняя часть**: `BasicTextField` (`padding(horizontal = 16.dp, top = 12.dp, bottom = 6.dp)`), `15.5.sp #F3F4F6`, курсор `#4D6BFE`, плейсхолдер `Спросите агента…` (`#6E727E`), `maxLines = 6`.
   - **Нижняя панель действий внутри капсулы** (`padding(start = 10.dp, end = 8.dp, bottom = 8.dp)`):
     - **Слева** (`Row`, `spacedBy(6.dp)`):
       - В режиме Draft (новый чат ещё не создан): чип выбора папки `📁 my-backend ▾` (`height = 30.dp`, `#23252D`, `RoundedCornerShape(15.dp)`) → открывает выбор проекта (`NewChatSheet` или быстрый picker).
       - В открытом чате: если у `conversation.options` есть `thought_level` (например, `High`) или `mode` (например, `Plan`), показывается **один** компактный чип быстрого переключения (`⚡ High ▾`, `height = 30.dp`, `#23252D`) — тап открывает `ModelAndOptionsSheet`.
     - **Справа**:
       - Круглая кнопка `36.dp` (`CircleShape`):
         - `state.prompting == true`: фон `#F3F4F6`, иконка `Stop` (квадрат `13.dp #0F1012`), `onClick = vm::stop`, `enabled = state.online && !state.stopping`.
         - `ready && text.isNotBlank()`: фон `#F3F4F6` (высокий контраст как в Kimi/Claude), иконка `ArrowUpward` (`18.dp #0F1012`).
         - Неактивное состояние (пустой текст / загрузка): фон `#272932`, иконка `ArrowUpward` (`18.dp #5E6270`).
   - **Режим `room.readOnly == true`**: вместо поля ввода отображается компактная капсула (`48.dp`, `#18191E`, обводка `#2A2C35`) с текстом `Только чтение` и кнопкой `Полный интерфейс` (если `webUi`).

---

### 2.4 Лист создания нового чата (`NewChatSheet`)

Заменяет текущий `AlertDialog` (`NewChatDialog`). Реализуется через `ModalBottomSheet` (`#16171B`, `RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)`).

```text
+------------------------------------------+
|                 ─────                    |  <- Drag handle (#3A3D48)
|  Новый чат                           ✕   |
+------------------------------------------+
|  АГЕНТ                                   |
|  [ ● Harness ] [ Antigravity ] [ Codex ] |  <- Выбор агента (pills)
|                                          |
|  ПРОЕКТ / ПАПКА                          |
|  ╭────────────────────────────────────╮  |
|  │ 📁 my-backend               ✓      │  |  <- Список проектов из истории +
|  │    ~/projects/my-backend│  |     allowedWorkspaces (без ручного ввода!)
|  ├────────────────────────────────────┤  |
|  │ 📁 deepseek-app                    │  |
|  │    ~/projects/deepseek… │  |
|  ├────────────────────────────────────┤  |
|  │ 📁 web-app                  │  |
|  ├────────────────────────────────────┤  |
|  │ +  Указать другой путь…            │  |  <- Раскрывает поле ввода только по запросу
|  ╰────────────────────────────────────╯  |
|                                          |
|  МОДЕЛЬ                                  |
|  [ По умолчанию ✓ ] [ deepseek-flash ]   |  <- Горизонтальные чипы известных моделей
|  [ deepseek-v4-flash ] [ Другая… ]       |     агента + ручной ввод при «Другая…»
|                                          |
|  ┌────────────────────────────────────┐  |
|  │            Начать чат              │  |  <- Full-width pill CTA (48dp, #F3F4F6)
|  └────────────────────────────────────┘  |
+------------------------------------------+
```

**Детали поведения `NewChatSheet`:**
- Может открываться с `preselectedCwd: String?` (например, по нажатию `+` напротив папки `my-backend` в drawer).
- Список папок собирается из объединения (dedup, newest-first):
  1. Уникальные реальные `cwd` из отфильтрованных чатов выбранного агента (исключая temp/e2e пути).
  2. `agent.allowedWorkspaces`.
  3. `agent.cwd` (если задан).
- Список пресетов моделей собирается из:
  1. `configOptions` (если модельная опция уже кэширована для этого агента в `ChatsViewModel`).
  2. Уникальные непустые `chat.model` из списка чатов этого агента (отсортированные по частоте/свежести).
  3. Чип `По умолчанию` (`model = null`) и `Другая…` (раскрывает `OutlinedTextField` для ручного ID модели).
- При нажатии `Начать чат`:
  - Если выбран другой агент (не текущий `state.selected`), сначала `vm.select(agentKey)`, затем после готовности соединения вызывается `vm.create(agentKey, cwd, model)` (или `ChatsViewModel` ставит отложенный `PendingCreate(agentKey, cwd, model)`, чтобы пользователю не приходилось жать дважды!).
  - **Важно про `model` для DSH / Antigravity**: на момент v1 в host-agent `dshChats.ts` и `antigravityChats.ts` метод `x/chats/new` принимает `{ cwd }`, а модель переключается через `session/set_config_option`. Поэтому после успешного `x/chats/new`, если пользователь выбрал конкретную `model`, `ChatsViewModel` автоматически ищет её в `snapshot.conversation.options` (категория `"model"`) и вызывает `setOption` — если модель совпадает с одним из `choices`, она применится прозрачно!

---

### 2.5 Лист выбора модели и параметров (`ModelAndOptionsSheet`)

Открывается по тапу на **ModelSelectorChip** в `ChatTopBar` (или на чип effort/mode в `KimiComposer`). `ModalBottomSheet` (`#16171B`):

1. **Заголовок**: иконка агента + `Параметры сессии` + имя агента (`DeepSeek Harness`).
2. **Секция «Модель»** (`option.category == "model" || option.id == "model"`):
   - Вертикальный список радио-строк (`44.dp`, `RoundedCornerShape(12.dp)`), выбранная подсвечена `#23252E` + галочка `#4D6BFE`.
   - Если `configOptions` не содержит моделей (например, Codex на открытой сессии или read-only чат): показывается текущая модель в виде информационной строки + кнопка `Новый чат с другой моделью` (открывает `NewChatSheet` с текущим `cwd`).
3. **Секция «Глубина рассуждения»** (`category == "thought_level"`):
   - Горизонтальный ряд сегментных капсул (`Low`, `Medium`, `High`, ...).
4. **Секция «Режим»** (`category == "mode"`):
   - Горизонтальный ряд сегментных капсул (`Default`, `Plan`, ...).
5. **Любые прочие `ConfigOption`**: отображаются аналогичными компактными списками ниже.
6. **Разделитель + быстрый переход «Сменить агента»**: 3 компактных чипа (`Harness`, `Antigravity`, `Codex`) — тап закрывает sheet и переключает агента (открывая drawer со списком чатов выбранного агента или Draft-экран).

---

### 2.6 Согласование вторичных экранов (без bottom bar)

Чтобы приложение ощущалось цельным тёмным продуктом (без «вспышек» белого экрана):
- `LoginScreen`, `HostsScreen`, `AgentsScreen`, `SettingsScreen`, `WebScreen`, `AcpScreen`, `TasksScreen` автоматически наследуют новую тёмную `KimiDarkColorScheme` из `MainActivity`.
- `Frame(...)` обновляется под тёмный плоский `TopAppBar` (`#0F1012`, иконка `ArrowBack` вместо текстового `‹ Назад`, `bottomBar` параметр убирается с `HostsScreen` / `SettingsScreen` или остаётся пустым).
- В `SettingsScreen` добавляется секция «Чаты» с переключателем:
  - **«Показывать служебные и тестовые чаты»** (`showHiddenChats`, по умолчанию `false`) — позволяет временно увидеть скрытые сабагенты/тесты для отладки.

---

## 3. Иерархия Jetpack Compose компонентов

### 3.1 Рекомендуемая структура файлов (`android/app/src/main/java/com/agentdeck/app/`)

```text
com/agentdeck/app/
  MainActivity.kt              # enableEdgeToEdge(dark), KimiTheme, NavHost без DeckTabs
  ChatsRepository.kt           # + поля source, agentId в ChatSummary
  ChatsViewModel.kt            # + ChatRoom.model, Draft state, PendingCreate, recentModels, project filter
  ui/
    theme/
      KimiTheme.kt             # KimiColors (CompositionLocal), KimiDarkColorScheme, KimiTypography, AgentBrand
    catalog/
      ChatCatalog.kt           # Чистая логика: фильтрация сабагентов/тестов, нормализация cwd, группировка по проектам
    drawer/
      KimiDrawer.kt            # ModalDrawerSheet: профиль, поиск, AppSwitcher, меню, Проекты, История чатов
      AppSwitcher.kt           # 3-сегментный переключатель Harness / Antigravity / Codex + host picker
      ProjectHistoryList.kt    # Секции «Проекты» и сгруппированная «История чатов»
    chat/
      KimiDeckShell.kt         # ModalNavigationDrawer + ChatCanvasScreen + BackHandler + ApprovalDialog
      ChatTopBar.kt            # ☰ + ModelSelectorChip + NewChat + MoreVert + ChatContextStrip
      ChatMessageList.kt       # LazyColumn(reverseLayout=true), UserBubble, AssistantBlock, Thinking/Tool/Plan, FAB ↓
      MarkdownMessage.kt       # Лёгкий парсер Markdown (заголовки, списки, inline/block code, чистые file/http ссылки)
      KimiComposer.kt          # Плавающий composer (R=24dp) + project/effort chip + Send/Stop button
      DraftEmptyCanvas.kt      # Экран нового чата + 3 недавних чата
    sheets/
      NewChatSheet.kt          # ModalBottomSheet: агент, проект/папка, модель
      ModelAndOptionsSheet.kt  # ModalBottomSheet: модель, reasoning effort, mode, смена агента
      ChatInfoSheet.kt         # ModalBottomSheet «О чате» с копированием пути и chatId
```

> **Зависимость Gradle (`android/app/build.gradle.kts`):** добавить `implementation("androidx.compose.material:material-icons-extended")` (версия управляется уже подключённым `compose-bom:2024.09.03`) для иконок `Folder`, `FolderOpen`, `EditNote`, `AutoAwesome`, `Terminal`, `ContentCopy`, `ArrowUpward`, `Stop`, `KeyboardArrowDown`, `Computer`, `OpenInBrowser`, `CheckCircle`, `ErrorOutline`, `Refresh`. Альтернатива для минимального размера APK — 12 компактных `ImageVector` в `ui/theme/KimiIcons.kt`.

### 3.2 Дерево Composables

```text
KimiTheme
 └─ DeckApp (NavHost, startDestination = "deck" -> "chats")
     ├─ KimiDeckShell (route = "chats")
     │   └─ ModalNavigationDrawer(drawerState)
     │       ├─ drawerContent = KimiDrawer
     │       │   ├─ DrawerProfileHeader(user, activeHost, allHosts, online, onSelectHost, onOpenSettings)
     │       │   ├─ DrawerSearchPill(query, onQueryChange)
     │       │   ├─ AppSwitcher(agents, selectedKey, online, reconnecting, onSelectAgent)
     │       │   ├─ DrawerMenuSection(canOpenWeb, hostsOnlineCount, hostsTotalCount, onNewChat, onOpenWeb, onOpenHosts)
     │       │   ├─ LazyColumn (weight = 1f)
     │       │   │   ├─ ProjectsSection(projects, selectedProjectKey, expandedAll, onToggleProject, onCreateInProject)
     │       │   │   └─ GroupedChatHistorySection(groups, expandedProjects, activeChatId, query, onToggleFolder, onOpenChat, onCreateInProject, onRefresh)
     │       │   └─ DrawerConnectionFooter(online, reconnecting, error, onRetry)
     │       └─ content = Scaffold(containerColor = KimiColors.canvas)
     │           ├─ topBar = Column
     │           │   ├─ ChatTopBar(activeAgent, activeModelLabel, onOpenDrawer, onOpenModelSheet, onNewChat, onOpenInfo, onOpenWeb, onRefresh)
     │           │   ├─ ChatContextStrip(projectName, chatTitle, onClick = onOpenInfo)
     │           │   └─ TopLoadingHairline(visible = busy || !online)
     │           └─ content = Column(Modifier.fillMaxSize().imePadding())
     │               ├─ StatusBannerSlot(readOnly, notice, error, online, reconnecting, onRetry, onOpenWeb)
     │               ├─ Box(Modifier.weight(1f))
     │               │   ├─ when {
     │               │   │   room == null -> DraftEmptyCanvas(agent, draftCwd, recentChats, onOpenChat, onPickProject)
     │               │   │   room.sessionId == null && busy -> ChatHistorySkeleton()
     │               │   │   else -> ChatMessageList(conversation, room, prompting, stopping, listState)
     │               │   │ }
     │               │   └─ ScrollToBottomFab(visible = showScrollDown, onClick = scrollToBottom)
     │               └─ KimiComposer(text, readOnly, ready, prompting, stopping, draftCwd, quickOption, onSend, onStop, onPickProject, onOpenOptions)
     ├─ NewChatSheet (ModalBottomSheet, when showNewChatSheet)
     ├─ ModelAndOptionsSheet (ModalBottomSheet, when showModelSheet)
     ├─ ChatInfoSheet (ModalBottomSheet, when showInfoSheet)
     └─ ApprovalDialog (тёмный AlertDialog / ModalBottomSheet, при state.approvals.firstOrNull())
```

---

## 4. Дизайн-система: цвета, типографика, отступы, формы

### 4.1 Цветовая палитра (Minimal Dark Kimi/Claude)

| Токен (`KimiPalette`) | Hex | Назначение |
|---|---|---|
| `canvas` | `#0F1012` | Основной фон экрана чата и `TopAppBar` |
| `drawerSurface` | `#141416` | Фон левого drawer (`ModalDrawerSheet`) |
| `sheetSurface` | `#16171B` | Фон `ModalBottomSheet` (`NewChatSheet`, `ModelAndOptionsSheet`) |
| `cardSurface` | `#16181D` | Карточки инструментов, code blocks, thinking pill, недавние чаты |
| `inputSurface` | `#1A1B20` | Фон `KimiComposer`, `DrawerSearchPill`, `ModelSelectorChip` |
| `switcherTrack` | `#191A1F` | Трек `AppSwitcher` |
| `elevatedSurface` | `#23252D` | Пузырь сообщения пользователя, активная строка в drawer, активный сегмент |
| `borderSubtle` | `#23252C` | Тонкие границы drawer, карточек, разделителей (`0.75.dp–1.dp`) |
| `borderDefault` | `#2B2E38` | Границы composer, search pill, model chip |
| `borderFocus` | `#464B5E` | Граница composer / search pill в фокусе |
| `textPrimary` | `#F3F4F6` | Заголовки, текст пользователя, активные пункты |
| `textBody` | `#E8EAF0` | Основной текст ответов ассистента (комфортный контраст ~15.5:1) |
| `textSecondary` | `#9BA0AE` | Подзаголовки, раскрытые размышления, неактивные иконки |
| `textMuted` | `#6E727E` | Метки времени, плейсхолдеры, заголовки секций, счётчики |
| `sendActiveBg` | `#F3F4F6` | Кнопка отправки / стоп в активном состоянии (как в Kimi/Claude) |
| `sendActiveFg` | `#0F1012` | Иконка стрелки / квадрата внутри кнопки отправки |
| `sendDisabledBg` | `#272932` | Неактивная кнопка отправки |
| `statusOnline` | `#34D399` | Хост/агент в сети, завершённый инструмент |
| `statusWarn` | `#F5B942` | Переподключение, read-only баннер, запрос разрешения |
| `statusWarnBg` | `#241E14` | Фон read-only / reconnect баннера |
| `statusError` | `#F87171` | Ошибка RPC/сети, проваленный инструмент |
| `statusErrorBg` | `#261619` | Фон баннера ошибки |
| `codeInlineBg` | `#1E2028` | Фон инлайн-кода в Markdown |

#### Акцентные цвета агентов (`AgentBrand`)

| Агент (`agent.id`) | Короткое имя | Акцент (`accent`) | Мягкий фон (`tint`) |
|---|---|---|---|
| `dsh` | `Harness` | `#4D6BFE` (DeepSeek indigo-blue) | `#1B2340` |
| `antigravity` | `Antigravity` | `#38BDF8` (sky cyan) | `#152836` |
| `codex` | `Codex` | `#A78BFA` (soft violet) | `#231E36` |
| прочие / custom | `agent.name` | `#94A3B8` (neutral slate) | `#1E222A` |

#### `KimiDarkColorScheme` (Material 3 mapping)

```kotlin
val KimiDarkColorScheme = darkColorScheme(
    primary = Color(0xFF4D6BFE),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFF1E2646),
    onPrimaryContainer = Color(0xFFDCE2FF),
    secondary = Color(0xFF9BA0AE),
    onSecondary = Color(0xFF0F1012),
    background = Color(0xFF0F1012),
    onBackground = Color(0xFFF3F4F6),
    surface = Color(0xFF0F1012),
    onSurface = Color(0xFFF3F4F6),
    surfaceVariant = Color(0xFF1A1B20),
    onSurfaceVariant = Color(0xFF9BA0AE),
    surfaceContainerLowest = Color(0xFF0F1012),
    surfaceContainerLow = Color(0xFF141416),
    surfaceContainer = Color(0xFF16181D),
    surfaceContainerHigh = Color(0xFF1A1B20),
    surfaceContainerHighest = Color(0xFF23252D),
    outline = Color(0xFF2B2E38),
    outlineVariant = Color(0xFF23252C),
    error = Color(0xFFF87171),
    onError = Color(0xFF2B0B0E),
    errorContainer = Color(0xFF261619),
    onErrorContainer = Color(0xFFFCA5A5),
)
```

> В `MainActivity.onCreate`: вызывать `enableEdgeToEdge(statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT), navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT))` до `setContent`, чтобы системные панели слились с `#0F1012` без чёрной полосы сверху.

### 4.2 Типографика

Базовый шрифт: системный `FontFamily.SansSerif` (Roboto / Inter-подобная читаемость на Android, нулевой overhead на вес APK) + `FontFamily.Monospace` для кода и вывода инструментов.

| Роль | Размер | Вес | Line height | Letter spacing | Цвет |
|---|---|---|---|---|---|
| Draft greeting | `22.sp` | `SemiBold` | `28.sp` | `-0.2.sp` | `textPrimary` |
| Sheet title | `18.sp` | `SemiBold` | `24.sp` | `0.sp` | `textPrimary` |
| Assistant body | `15.5.sp` | `Normal` | `24.sp` | `0.1.sp` | `textBody` |
| User bubble | `15.5.sp` | `Normal` | `22.sp` | `0.1.sp` | `textPrimary` |
| Composer input | `15.5.sp` | `Normal` | `22.sp` | `0.sp` | `textPrimary` |
| Profile / Drawer item | `14.sp` | `Medium` / `Normal` | `20.sp` | `0.sp` | `textPrimary` / `#DDE0E8` |
| Model chip | `13.5.sp` | `Medium` | `18.sp` | `0.sp` | `textPrimary` |
| Thinking / Tool title | `13.sp` | `Medium` | `18.sp` | `0.sp` | `#D5D8E2` |
| Code block | `13.sp` | `Normal` (`Monospace`) | `19.sp` | `0.sp` | `#DCE1EC` |
| App Switcher tab | `12.5.sp` | `SemiBold` / `Medium` | `16.sp` | `0.sp` | `textPrimary` / `textSecondary` |
| Context strip / meta | `12.sp` | `Normal` | `16.sp` | `0.sp` | `textMuted` |
| Section header (`ПРОЕКТЫ`) | `11.sp` | `SemiBold` | `14.sp` | `0.8.sp` | `textMuted` |
| Relative time (`3м`, `2ч`) | `11.sp` | `Normal` | `14.sp` | `0.sp` | `textMuted` |

### 4.3 Сетка отступов, радиусов и размеров

- **Базовый шаг**: `4.dp`.
- **Горизонтальные поля**:
  - `ChatCanvasScreen` сообщения: `16.dp` (внешний край `KimiComposer`: `12.dp`).
  - `KimiDrawer` внутренний отступ: `14.dp` горизонтально, элементы списка `padding(horizontal = 10.dp)`.
  - `ModalBottomSheet` внутренний отступ: `20.dp` горизонтально, `bottom = 24.dp + navigationBarsPadding()`.
- **Вертикальные интервалы**:
  - Между блоками одного хода (thinking → tool → assistant text): `8.dp`.
  - Между ходами (user ↔ assistant): `18.dp`.
  - Между строками чатов в папке drawer: `2.dp`.
  - Между группами проектов в drawer: `10.dp`.
- **Радиусы скругления**:
  - `KimiComposer`, `ModalBottomSheet` top: `24.dp`.
  - `DrawerSearchPill`: `22.dp` (полная капсула).
  - `KimiDrawer` right edge: `20.dp`.
  - `UserMessageBubble`: `18.dp` (`bottomEnd = 6.dp`).
  - `ModelSelectorChip`: `17.dp`.
  - `AppSwitcher` outer: `14.dp`, inner active pill: `11.dp`.
  - `ToolCallAccordion`, `CodeBlock`, `PlanCard`, banners: `12.dp`.
  - `DrawerMenuItem`, `ProjectRow`, `ChatDrawerRow`, `ThinkingAccordion`: `10.dp`.
- **Минимальная зона нажатия**: `48.dp × 48.dp` для иконок в `ChatTopBar`, кнопки настроек в профиле и Send/Stop.

---

## 5. Маппинг состояния и данных (`ChatSummary` / `cwd` / `workspace`)

### 5.1 Расширение моделей в Android

В `ChatsRepository.kt` дополнить `ChatSummary` (обратная совместимость сохранена через дефолты):

```kotlin
@Serializable
internal data class ChatSummary(
    val id: String,
    val title: String,
    val cwd: String,
    val preview: String? = null,
    val updatedAt: String? = null,
    val model: String? = null,
    val source: String? = null,   // "dsh" | "antigravity" | "codex" | "custom"
    val agentId: String? = null,
)
```

В `ChatsViewModel.kt` дополнить `ChatRoom`:

```kotlin
internal data class ChatRoom(
    val chatId: String,
    val title: String,
    val cwd: String,
    val model: String? = null,        // из ChatSummary.model или выбранной при создании
    val sessionId: String? = null,
    val truncated: Boolean = false,
    val readOnly: Boolean = false,
    val notice: String? = null,
)
```

И добавить в `ChatsState`:

```kotlin
internal data class ChatsState(
    // существующие поля:
    val agents: List<ChatAgent> = emptyList(),
    val selected: ChatAgentKey? = null,
    val directoryReady: Boolean = false,
    val chats: List<ChatSummary>? = null,
    val room: ChatRoom? = null,
    val conversation: Conversation = Conversation(),
    val online: Boolean = false,
    val reconnecting: Boolean = false,
    val busy: Boolean = false,
    val prompting: Boolean = false,
    val stopping: Boolean = false,
    val error: String? = null,
    val approvals: List<Approval> = emptyList(),
    // новые поля для Kimi UI:
    val hosts: List<Host> = emptyList(),
    val draftCwd: String? = null,
    val cachedModelOptions: Map<ChatAgentKey, List<Choice>> = emptyMap(),
)
```

### 5.2 Модели каталога проектов (`ui/catalog/ChatCatalog.kt`)

Чистый, не зависящий от Android UI-слой (100% покрывается JUnit-тестами):

```kotlin
internal data class ProjectGroup(
    val key: String,                 // нормализованный lowercase cwd или "__general__"
    val displayName: String,         // "my-backend", "work/app" при коллизии, или "Общие"
    val rawCwd: String,              // оригинальный путь для создания нового чата
    val shortPath: String,           // "~/projects/my-backend"
    val isGeneral: Boolean,          // true для home dir / пустого cwd
    val chats: List<ChatSummary>,    // отсортированы по updatedAt DESC
    val latestAt: Instant?,          // max updatedAt среди chats
)

internal data class ChatCatalog(
    val visibleChats: List<ChatSummary>,
    val hiddenCount: Int,
    val projects: List<ProjectGroup>, // реальные проекты + «Общие» в конце
    val recentChats: List<ChatSummary>, // top 3 для DraftEmptyCanvas
    val workspaceOptions: List<WorkspaceChoice>, // проекты + allowedWorkspaces для NewChatSheet
    val knownModels: List<String>,    // уникальные модели из chats для NewChatSheet
)

internal data class WorkspaceChoice(
    val cwd: String,
    val displayName: String,
    val shortPath: String,
    val chatCount: Int,
)
```

### 5.3 Фильтрация сабагентов и тестовых чатов (двухуровневая)

#### Уровень A — Android client-side (`ChatCatalog.isHiddenChat`, обязательно в этом релизе)

Функция `isHiddenChat(chat: ChatSummary): Boolean` скрывает чат (если в настройках выключен `showHiddenChats`), когда выполнено **любое** условие:

1. **Пустой чат**: `chat.title.isBlank() && chat.preview.isNullOrBlank()`.
2. **Временный / тестовый путь `cwd`** (нормализованный lowercase):
   - начинается с `/var/folders/`, `/private/var/folders/`, `/tmp/`, `/private/tmp/`
   - содержит сегмент `agentdeck-chats-`, `agentdeck-e2e`, `agentdeck-smoke`, `agentdeck-test`
3. **Тестовый / smoke-промпт** (`title.trim()` или `preview.trim()` без учёта регистра):
   - точное совпадение или префикс: `reply with exactly: ok`, `reply with one word: ok`, `reply with ok`, `acknowledge` (при длине заголовка `< 40`)
4. **Признаки сабагента в `preview` / `title`**:
   - `preview` содержит `your final answer is delivered automatically if your parent` (case-insensitive)
   - `preview` содержит `<subagent` или `you are a subagent`
   - `title` начинается с `ответь одной строкой:` при наличии `delivered automatically` в `preview`

#### Уровень B — Рекомендуемое улучшение в Host Agent (отдельная задача вне Android-PR)

По анализу `~/.dsh/storages/session_projcache/sessions/*.json`: **60 из 95** сессий DSH являются сабагентами и имеют структурированный ключ `rows.subagent.val.identity` (при этом у длинных промптов маркер `"delivered automatically if your parent"` обрезается `.slice(0, 240)` в `dshChats.ts`).

Рекомендуется отдельной правкой в `apps/host-agent/src/chats/dshChats.ts` добавить 1 строку в `DshChats.list()`:
```ts
if (asRecord(val("subagent")).identity) return undefined;
```
Тогда 100% DSH-сабагентов отсекутся ещё на хосте, а Android-фильтр уровня A останется защитой от старых версий host-agent и e2e-сессий в Antigravity/Codex.

### 5.4 Нормализация `cwd` и группировка по проектам

Алгоритм `buildChatCatalog(chats, agent, query, showHidden)`:

1. **Фильтрация шума**: разделить `chats` на `visible` и `hidden` через `isHiddenChat` (если `!showHidden`).
2. **Нормализация пути (`normalizePath(cwd)`)**:
   - заменить `\` на `/`, схлопнуть `//` → `/`, убрать хвостовой `/` (кроме корневого `/`).
3. **Определение «Общие» (`isGeneralWorkspace(norm)`)**:
   - `norm.isBlank() || norm == "/" || norm == "~"`
   - или путь соответствует корню домашней директории: regex `^/(Users|home)/[^/]+$` или `^[A-Za-z]:/Users/[^/]+$`.
   - Для таких чатов `key = "__general__"`, `displayName = "Общие"`, `isGeneral = true`.
4. **Извлечение имени проекта**:
   - Базовое имя = последний сегмент пути (`norm.substringAfterLast('/')`).
   - **Разрешение коллизий**: если два разных `norm.lowercase()` дали одинаковый `basename`, для обоих используется `parent/basename` (например, `work/app` и `archive/app`).
   - `shortPath`: заменить префикс `^/(Users|home)/[^/]+` на `~` (например, `~/projects/my-backend`).
5. **Поиск (`query.trim()`)**:
   - Если `query.isNotEmpty()`, оставить чаты, у которых `chat.displayTitle`, `project.displayName` или `chat.preview` содержит `query` (`ignoreCase = true`). Пустые после поиска группы не отображаются.
6. **Сортировка**:
   - Внутри каждой группы: `compareByDescending<ChatSummary> { it.time }`.
   - Группы: сначала реальные проекты (`!isGeneral`) по `latestAt DESC`, затем `«Общие»` (если не пуста).
7. **Очистка заголовка (`cleanTitle`)**:
   - Убрать переводы строк (`\n` → пробел), схлопнуть двойные пробелы, убрать ведущие `@/Users/.../` если заголовок — сырой путь к файлу (превратить `@/Users/.../GIGACHAT-SETUP.md` в `GIGACHAT-SETUP.md`).
8. **Компактное время в drawer (`compactChatTime`)**:
   - `< 60с` → `сейчас`
   - `< 60м` → `${m}м`
   - `< 24ч` → `${h}ч`
   - вчера (по локальной дате `ZoneId.systemDefault()`) → `вчр`
   - `< 7д` → `${d}д`
   - старше → `dd.MM` (если другой год — `dd.MM.yy`)

### 5.5 Определение имени модели в `ModelSelectorChip`

Приоритет источника для подписи на чипе:
1. Текущая выбранная опция в `conversation.options` где `category == "model" || id == "model"` → `choice.label`.
2. `state.room?.model` (приходит из `ChatSummary.model` ещё до окончания `x/chats/open`, и работает для Codex).
3. Короткое имя активного агента (`Harness`, `Antigravity`, `Codex`).

Сокращение слишком длинных ID моделей для чипа (например, `nvidia/nemotron-3-ultra-550b-a55b` → `nemotron-3-ultra-550b-a55b` — отбросить vendor-префикс до `/` в компактном чипе, но показывать полное имя в `ModelAndOptionsSheet`).

### 5.6 Изменения в `ChatsViewModel` и `AppContainer` (DataStore)

- **Сохранение предпочтений (`AppContainer`)**:
  - Уже есть: `chat_agent:{origin}:{userId}` (активный `ChatAgentKey`).
  - Добавить: `last_project:{origin}:{userId}:{agentId}` (последний выбранный `cwd` для Draft-экрана) и `show_hidden_chats` (`Boolean`, default `false`).
- **Переключение агента без разрушения UX**:
  - `select(key)` переключает активный агент; если пользователь открывает drawer и меняет агент в `AppSwitcher`, `room` сбрасывается в `null` (Draft для нового агента), а drawer **не закрывается** — пользователь сразу видит проекты нового агента.
  - Переключение хоста в `DrawerProfileHeader`: выбирает того же `agentId` на новом хосте (если есть), иначе первый chat-агент нового хоста.
- **Создание чата из Draft-экрана (Instant Draft Send)**:
  - Если `state.room == null` и пользователь ввёл текст в `KimiComposer` и нажал `↑`:
    1. `ChatsViewModel.sendInDraft(text, cwd, model)` вызывает `x/chats/new(cwd, model)`.
    2. После получения `snapshot` (и при необходимости `setOption` для `model`) немедленно отправляет `prompt(text)`.
  - Это даёт «настоящее» поведение Kimi/Claude: открыл приложение → сразу написал вопрос → получил ответ без лишних диалогов.
- **Кэширование моделей**: при каждом `applySnapshot` или `withOptions`, если в `conversation.options` есть опция `model`, её `choices` сохраняются в `state.cachedModelOptions[selected]` для использования в `NewChatSheet`.

---

## 6. Жесты, анимации и состояния (Empty / Loading / Error)

### 6.1 Жесты и навигация «Назад»

| Жест / Действие | Поведение |
|---|---|
| Свайп вправо от левого края экрана чата | Плавно открывает `KimiDrawer` (стандартный `gesturesEnabled = true` в `ModalNavigationDrawer`); при открытии автоматически скрывается клавиатура (`LocalSoftwareKeyboardController.current?.hide()`). |
| Свайп влево по drawer / тап по scrim | Закрывает `KimiDrawer`. |
| Тап по чату в drawer | Закрывает drawer (`scope.launch { drawerState.close() }`) и вызывает `vm.open(chat)`. |
| Тап по заголовку папки проекта в drawer | Плавно (`AnimatedVisibility`) сворачивает/разворачивает список чатов папки. По умолчанию раскрыты: папка активного чата + 2 самые свежие папки (при активном поиске — все с совпадениями). |
| Pull-to-refresh в drawer | `PullToRefreshBox` вокруг `LazyColumn` истории → `vm.refresh()`. |
| Скролл вверх в ленте чата | Скрывает клавиатуру (опционально) и показывает плавающую кнопку `↓` (`ScrollToBottomFab`), когда `firstVisibleItemIndex > 1` (в `reverseLayout = true`). |
| Тап по `↓` | `listState.animateScrollToItem(0)`. |
| Long-press по строке чата в drawer | Компактное контекстное меню: `Открыть`, `Новый чат в «<Проект>»`, `О чате` (копировать ID/путь). |
| Long-press по ответу ассистента | Стандартное выделение текста (`SelectionContainer`) + кнопка `Копировать` в футере ответа. |
| **Системная кнопка «Назад» (`BackHandler` приоритет)** | 1) Закрыть открытый `ModalBottomSheet` → 2) Закрыть `KimiDrawer`, если открыт → 3) Очистить поиск в drawer → 4) Если открыт `ChatRoom`, перейти в Draft или открыть drawer (на выбор: **рекомендуется открыть `KimiDrawer`**, чтобы «Назад» из чата возвращал к проектам и чатам, а повторное «Назад» закрывало приложение). |
| Поворот экрана / смена конфигурации | `ChatsViewModel` хранит `state`, `rememberSaveable` хранит текст composer'а, `query`, `selectedProjectKey`, состояние раскрытия `Thinking`/`Tool` блоков. |

### 6.2 Матрица состояний (Empty / Loading / Offline / Error)

| Состояние | Где отображается | Визуальное решение и русский текст |
|---|---|---|
| Идёт загрузка списка хостов (`!directoryReady`) | `KimiDrawer` | 4 тёмных shimmer-плейсхолдера (`#1C1D22` ↔ `#24262E`) в зоне проектов/чатов. |
| Нет ни одного хоста / chat-агента | `KimiDrawer` + `DraftEmptyCanvas` | Иконка компьютера, заголовок `Нет подключённых агентов`, описание `Подключите компьютер в разделе «Компьютеры»`, кнопка-капсула `Открыть компьютеры`. |
| Идёт подключение к агенту (`!online && chats == null`) | `KimiDrawer` + `ChatTopBar` | Тонкая `2.dp` полоска прогресса под шапкой + в drawer 5 shimmer-строк и подпись `Подключение к <Агент>…`. |
| У агента 0 видимых чатов | `KimiDrawer` | Спокойная заглушка: `Пока нет чатов`, подпись `Начните первый диалог с <Агент>` + кнопка `Новый чат`. |
| Все чаты оказались скрытыми (служебные/тестовые) | `KimiDrawer` | `Нет пользовательских чатов` + `Скрыто служебных: N` (кликабельная ссылка на Настройки). |
| Поиск не дал результатов | `KimiDrawer` | `Ничего не найдено по запросу «<query>»` + кнопка `Сбросить поиск`. |
| Загрузка истории чата (`room != null && room.sessionId == null && busy`) | `ChatCanvasScreen` | Тёмный скелетон из 3 блоков (1 правый короткий user-блок + 2 левых блока строк assistant) — без пустого белого/чёрного экрана. |
| Новый чат без сообщений (`room.sessionId != null && items.isEmpty()`) | `ChatCanvasScreen` | `DraftEmptyCanvas` с названием проекта и подсказкой `Напишите сообщение, чтобы начать`. |
| Стриминг ответа (`state.prompting`) | `ChatMessageList` + `KimiComposer` | В футере ответа — мягкая пульсирующая точка `6.dp` цвета агента + `Отвечает…` (или `Останавливаем…`); в composer кнопка `↑` превращается в `■`. |
| Усечённая история (`room.truncated`) | Верх ленты (`ChatMessageList`) | Тихая капсула `#18191E`: `Показаны последние 300 сообщений`. |
| Чат только для чтения (`room.readOnly`) | Над лентой + `KimiComposer` | Янтарный компактный баннер с `room.notice` + кнопка `Полный интерфейс` (для DSH); composer заменён на read-only плашку. |
| Разрыв соединения / переподключение | `DrawerConnectionFooter` + баннер в чате | Янтарная точка + `Переподключение…` + `Повторить`. Существующая загруженная история чата остаётся видимой (не стирается). |
| Ошибка открытия чата (`error != null && sessionId == null`) | `ChatCanvasScreen` | Тёмно-красная карточка (`#261619`, текст `#FCA5A5`) с понятным текстом ошибки + кнопка `Повторить открытие` и `Выбрать другой чат`. |
| Запрос разрешения (`state.approvals`) | Поверх `KimiDeckShell` | Тёмный `ModalBottomSheet` (или стилизованный `AlertDialog` в палитре `KimiDarkColorScheme`) с заголовком `Запрос разрешения`, описанием инструмента, кнопками вариантов и `Отклонить`. |

---

## 7. Приоритезированный план реализации для Android-разработчика

### P0 — Базовая архитектура, тёмная тема и рабочий цикл чатов (MVP редизайна)

- [ ] **P0.1. Тема и edge-to-edge (`ui/theme/KimiTheme.kt`, `MainActivity.kt`, `android/app/build.gradle.kts`)**
  - Добавить `material-icons-extended` в `build.gradle.kts` (или локальный набор `ImageVector`).
  - Реализовать `KimiPalette` (`CompositionLocal`), `KimiDarkColorScheme`, `KimiTypography`, `AgentBrand` (`dsh`, `antigravity`, `codex`).
  - В `MainActivity.onCreate` включить `enableEdgeToEdge` с тёмными system bars и применить `KimiTheme` по умолчанию.
  - Убрать `DeckTabs` (`NavigationBar`), оставить `NavHost` с переходами `chats` → `hosts` / `host/{host}` / `web/{host}/{agent}` / `settings`.
- [ ] **P0.2. Каталог чатов, фильтрация и группировка (`ui/catalog/ChatCatalog.kt`, `ChatsRepository.kt`)**
  - Добавить `source: String? = null`, `agentId: String? = null` в `ChatSummary`.
  - Реализовать `isHiddenChat`, `normalizePath`, `isGeneralWorkspace`, `disambiguateProjectNames`, `buildChatCatalog`, `cleanTitle`, `compactChatTime`.
  - Написать unit-тесты `android/app/src/test/java/com/agentdeck/app/ChatCatalogTest.kt` (проверка фильтрации `/var/folders/...`, `agentdeck-e2e-workspace`, `Reply with exactly: OK`, сабагентских превью, коллизий имён папок, группировки `«Общие»`, поиска и сортировки).
- [ ] **P0.3. Обновление `ChatsViewModel.kt` и `Relay.kt` (`AppContainer`)**
  - Добавить `model: String?` в `ChatRoom`; `hosts`, `draftCwd`, `cachedModelOptions` в `ChatsState`.
  - Реализовать `sendInDraft(text, cwd, model)` (создание сессии + автоматический `setOption` модели при наличии + немедленный `session/prompt`).
  - Добавить `PendingCreate` на случай выбора другого агента в `NewChatSheet`.
  - Добавить в `AppContainer` сохранение `lastProject(session, agentId)` и `showHiddenChats`.
- [ ] **P0.4. Левый Drawer (`ui/drawer/KimiDrawer.kt`, `AppSwitcher.kt`, `ProjectHistoryList.kt`)**
  - Собрать `DrawerProfileHeader` (с селектором хоста при `hosts.size > 1`), `DrawerSearchPill`, `AppSwitcher` (`Harness` / `Antigravity` / `Codex`), `DrawerMenuSection`, `ProjectsSection`, `GroupedChatHistorySection` и `DrawerConnectionFooter`.
  - Подключить `PullToRefreshBox`, раскрытие/сворачивание папок проектов и фильтр по выбранному проекту.
- [ ] **P0.5. Экран чата и простой Composer (`ui/chat/KimiDeckShell.kt`, `ChatTopBar.kt`, `ChatMessageList.kt`, `KimiComposer.kt`, `DraftEmptyCanvas.kt`)**
  - Реализовать `ModalNavigationDrawer` + `ChatTopBar` с `ModelSelectorChip` + `ChatContextStrip`.
  - Переверстать сообщения: правые тёмные пузыри для `user`, полноширинный текст на холсте для `assistant`, свёрнутые аккордеоны для `thinking` и `tool_call`, компактный `PlanCard`.
  - Реализовать плавающий `KimiComposer` (`R=24.dp`) с круглой кнопкой `↑`/`■`, чипом проекта (в Draft) или effort/mode (в активном чате), и read-only режимом.
  - Настроить цепочку `BackHandler` и скрытие клавиатуры при открытии drawer.
- [ ] **P0.6. Bottom Sheets (`ui/sheets/NewChatSheet.kt`, `ModelAndOptionsSheet.kt`, `ChatInfoSheet.kt`)**
  - Заменить `NewChatDialog` на `NewChatSheet` с выбором агента, папок из истории/`allowedWorkspaces` и пресетов моделей.
  - Реализовать `ModelAndOptionsSheet` для переключения модели, глубины рассуждения, режима и быстрого переключения агента.
  - Реализовать `ChatInfoSheet` («О чате») с копированием пути и `chatId`.

### P1 — Полировка Kimi/Claude UX и читаемость сообщений

- [ ] **P1.1. Лёгкий Markdown-рендерер (`ui/chat/MarkdownMessage.kt`)**
  - Заголовки `#`/`##`/`###`, `**bold**`, `*italic*`, инлайн `` `code` ``, блоки кода ` ``` ` с языком, горизонтальным скроллом и кнопкой `Копировать`.
  - Преобразование ссылок `[name](file:///...)` в компактные чипы с копированием пути, а `[label](https://...)` — в кликабельные ссылки.
  - Unit-тесты парсера в `MarkdownMessageTest.kt`.
- [ ] **P1.2. Скелетоны, FAB и микро-анимации**
  - `ChatHistorySkeleton` (при открытии чата) и `DrawerSkeleton` (при первичной загрузке).
  - `ScrollToBottomFab` (`↓`) с плавным появлением в `ChatMessageList`.
  - Пульсирующий индикатор стриминга в футере ответа и в иконке активного агента.
  - Long-press меню на строке чата в drawer (`Открыть`, `Новый чат в проекте`, `О чате`).

### P2 — Гармонизация вторичных экранов и опциональное улучшение хоста

- [ ] **P2.1. Вторичные экраны в единой тёмной палитре**
  - Обновить `Frame(...)` в `MainActivity.kt` (плоский `#0F1012` `TopAppBar`, иконка `ArrowBack`).
  - В `SettingsScreen` добавить переключатель «Показывать служебные и тестовые чаты».
  - Убедиться, что `LoginScreen`, `HostsScreen`, `AgentsScreen`, `WebScreen`, `ApprovalDialog` корректно контрастируют в `KimiDarkColorScheme`.
- [ ] **P2.2. Рекомендуемая доработка host-agent (отдельная задача)**
  - В `apps/host-agent/src/chats/dshChats.ts` пропускать сессии, у которых `Boolean(asRecord(val("subagent")).identity)` истинно (убирает все 60+ DSH-сабагентов независимо от длины превью).
  - В `apps/host-agent/src/chats/dshChats.ts` и `antigravityChats.ts` поддержать параметр `model` в `x/chats/new` (или сохранить текущий fallback на `session/set_config_option` со стороны Android).

---

## 8. Чек-лист приёмки и проверки сборки

После реализации Android-разработчик должен выполнить:

1. `cd android && ./gradlew testDebugUnitTest assembleDebug` — все unit-тесты (включая `WireTest` и новый `ChatCatalogTest`) зелёные, debug APK собирается без ошибок.
2. **Проверка на эмуляторе против production relay (`https://relay.example.com:8444`)**:
   - Вход под владельцем → открывается тёмный Kimi-экран без нижней панели вкладок и без белой/фиолетовой темы.
   - Свайп вправо / тап `☰` → открывается `KimiDrawer`: виден профиль, скруглённый поиск, 3-сегментный `AppSwitcher` (`Harness` / `Antigravity` / `Codex`), секция «Проекты» (`my-backend`, `web-app`, `mobile-app`, …) и «История чатов», сгруппированная под папками проектов.
   - В списке **нет** `Reply with exactly: OK`, `/var/folders/...`, `agentdeck-e2e-workspace` и сабагентских промптов.
   - Переключение между `Harness`, `Antigravity` и `Codex` обновляет проекты и историю внутри drawer.
   - Тап по реальному чату в любом из трёх агентов открывает полную историю (user справа, assistant на всю ширину с отформатированным Markdown, thinking свёрнут, tool-карточки свёрнуты), сверху отображается `ModelSelectorChip`, тап по нему позволяет сменить модель/effort, отправка сообщения стримится и останавливается кнопкой `■`.
   - `NewChatSheet` позволяет выбрать агента, проект из списка папок и модель и начать новый диалог.
   - «Полный интерфейс» DSH открывается из drawer и из меню чата (`⋮`).
   - Снять новые контрольные скриншоты (`docs/screenshots/kimi-drawer.png`, `kimi-chat.png`, `kimi-new-chat.png`) и сравнить с референсом.
