Ниже список реальных ошибок проекта Artel в порядке убывания критичности.

---

### Критические (безопасность, неработоспособность UI, гонки и дедлоки)

#### 1. Конфликт CSP и inline-обработчиков ломает почти все кнопки интерфейса
- **Где:** [index.html](file:///D:/CLaudeChats/artel/src/renderer/index.html#L5) (метатег CSP, кнопки `#L59-L141`) и [main.ts](file:///D:/CLaudeChats/artel/src/renderer/main.ts#L114-L204) (`renderSide`, `renderHome`, `optRow`, `renderMsg`, `renderPlanbar`, `renderTL`, `showHC`, `renderDrawer`, `renderSkills`, `ui.rules`).
- **Что не так:** В `Content-Security-Policy` указано `script-src 'self'` без `'unsafe-inline'`, но почти все действия UI привязаны через HTML-атрибуты `onclick="..."` и `oninput="..."`.
- **Почему:** Chromium в Electron блокирует любые inline event handlers при `script-src 'self'`. В живом окне работают только `Enter`/`Escape` и клик по `[data-ag]`, подписанные через `addEventListener`, а остальные кнопки («Начать», выбор папки/режима/бюджета, чаты, «Разрешить/Отклонить», «Стоп», вкладки, смена модели, удаление чата) при клике мышью блокируются CSP. Автопроверки `snaps()` и `selftest()` в [index.ts](file:///D:/CLaudeChats/artel/src/main/index.ts#L279-L307) этого не поймали, так как вызывают `ui.*` через `webContents.executeJavaScript`, обходя CSP.
- **Как исправить:** Не добавлять `'unsafe-inline'` в `script-src`, а заменить все `onclick`/`oninput` на `data-*` атрибуты (`data-act`, `data-id` и т.п.) и обрабатывать их через делегирование `document.addEventListener('click', ...)` и `'input'` в `main.ts`.

---

#### 2. Инъекция команд, запуск произвольных файлов и Path Traversal в IPC + сломанный `openNative` для Antigravity
- **Где:** [index.ts](file:///D:/CLaudeChats/artel/src/main/index.ts#L163-L173) (`openNative`) и [index.ts](file:///D:/CLaudeChats/artel/src/main/index.ts#L247-L271) (`wireRest`: `openFolder`, `deleteRoom`).
- **Что не так:**
  1. В `openNative` значения `room.cwd` и `a.sessionId` интерполируются прямо в shell-команду (`cmd /k cd /d "${room.cwd}" && ${cmd}` с `windowsVerbatimArguments: true` и `x-terminal-emulator -e cd "${room.cwd}" && ${cmd}`, а в `wt.exe` символ `;` в `room.cwd` режет аргументы как разделитель команд Windows Terminal). При этом для `a.h === 'ag'` всегда формируется `claude --resume ...` вместо запуска `agy`.
  2. `ipcMain.handle('openFolder', (_e, p) => shell.openPath(p))` открывает любой присланный путь (в `renderTL` он берётся из путей событий агента `e.d`, а в [main.ts](file:///D:/CLaudeChats/artel/src/renderer/main.ts#L287-L292) `dirPath` на macOS/Linux ещё и склеивает путь через `\\`).
  3. В `deleteRoom` путь `path.join(roomsDir(), id + '.json')` передаётся в `rmSync` без валидации `id`.
- **Почему:**
  1. Папка вида `D:\R&D` ломает команду, а спецсимволы `"` / `&` / `$()` в имени папки или в `sessionId` из файла комнаты дают прямую инъекцию команд; кнопка «Открыть в Antigravity» гарантированно падает в `claude`.
  2. `shell.openPath` на `.exe`/`.bat`/`.cmd`/`.lnk`/UNC-пути запускает исполняемый файл, а не проводник.
  3. Передача `id` с `../` позволяет удалить любой `.json`-файл на диске пользователя.
- **Как исправить:** В `openNative` проверять `/^[\w-]+$/.test(a.sessionId)`, передавать рабочую директорию через опцию `{ cwd: room.cwd }` в `spawn` без `cd`, а для `a.h === 'ag'` вызывать `agy --conversation <id>`. В `openFolder` проверять `statSync(p).isDirectory()` и принадлежность `room.cwd` или `~/.claude/skills` (в `dirPath` использовать `/` вместо `\\`). В `deleteRoom` и `saveRoom` валидировать `/^[\w-]+$/.test(id)`.

---

#### 3. Обход подтверждения команд и `NO_EDIT` через `Bash(node:*)`, поломка `--allowedTools` на запятых и `ENAMETOOLONG` у `agy` на Windows
- **Где:** [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L28) (`SAFE_CMDS`, `launch` `#L253`, `permission` `#L312`) и [runners.ts](file:///D:/CLaudeChats/artel/src/main/runners.ts#L83) (`runClaude`, `runAgy` `#L168-L171`).
- **Что не так:**
  1. `SAFE_CMDS` включает `'Bash(node:*)'`, и `launch` передаёт `a.allowed` даже старосте (`leadTurn`), на совещание (`discuss`) и при записи памятки (`freshContext`), где стоит `disallowed: NO_EDIT`.
  2. В `permission()` разрешённая команда пушится как `Bash(${m.cmd})`, а `runClaude` склеивает список через `o.allowed.join(',')`.
  3. В `runAgy` склеенный `system + prompt` передаётся последним аргументом CLI `-p <prompt>`, а не через `stdin`.
- **Почему:**
  1. `node -e "..."` позволяет агенту выполнять любой системный код и перезаписывать любые файлы без карточки «Разрешить» и в обход `NO_EDIT`.
  2. Любая одобренная команда с запятой (например, `git log --format="%h,%s"`) бьётся `.join(',')` на два битых правила.
  3. В Windows лимит длины командной строки `CreateProcessW` — 32 767 символов; когда `workerSystem` + `memo` + `teamMemory` + `notes`/большой запрос превышают лимит, `spawn` падает с `ENAMETOOLONG` (и раскрывает промпт в списке процессов ОС).
- **Как исправить:** Убрать `Bash(node:*)` из `SAFE_CMDS` и не передавать `Bash`-разрешения в read-only вызовах (`discuss`, `freshContext`), передавать каждый элемент `o.allowed` отдельным аргументом после `--allowedTools`, а в `runAgy` подавать промпт через `stdin` (как в `runClaude` и `runCodex`).

---

#### 4. Гонки и зависание комнаты в `freshContext` + потеря сессии при паузе или ошибке памятки
- **Где:** [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L216-L237) (`freshContext`) и [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L293-L297) (`launch`).
- **Что не так:**
  1. В `launch().then()` вызов `freshContext` откладывается через `queueMicrotask`, и сразу делается `return r`, пробуждая вызывающий код (`leadTurn`, `discuss`, `runTask`, `drainInbox`) параллельно с начавшимся `freshContext`.
  2. В конце `freshContext` вызывается только `this.drainInbox(id)`, но не `this.afterWorker(a)` / `this.dispatch()`.
  3. Сброс `a.sessionId = undefined`, `a.ctx = 0` и сообщение об успешном сохранении памятки стоят после `try/finally` без проверки `r.ok` и `r.killed`.
- **Почему:**
  - У старосты `freshContext('lead')` вызывает `launch` мимо `this.leadChain`: следующий `leadTurn` запускается параллельно с записью памятки на том же `--resume <sessionId>`, затирает `this.runs.get('lead')`, а завершение `freshContext` обнуляет `lead.sessionId` поверх нового хода. Аналогичная гонка двух параллельных запусков одного агента возникает между раундами `discuss` (`#L548-L561`) и при возврате задачи на доработку в `handleLead` (`#L411`, где `runTask` вызывается без проверки `this.runs.has`).
  - Пока исполнитель пишет памятку (`this.runs.has(id) === true`), `dispatch()` (`#L466`) и `afterWorker()` (`#L526`) пропускают его следующую задачу; когда `freshContext` завершается при пустом `inbox`, `dispatch()` больше никто не вызывает — комната навсегда зависает в `phase: 'working'`.
  - Если во время записи памятки нажали «Стоп» или CLI вернул ошибку (`!r.ok`), агент теряет `sessionId` вообще без памятки `a.memo`, а в чат пишется ложное «Памятка сохранена».
- **Как исправить:** Дожидаться завершения автоперехода `freshContext` внутри цепочки (для `lead` — внутри `leadChain`, для остальных — блокируя `runTask`/`dispatch` по `this.cleaning.has(id)`), при `!r.ok || r.killed` выходить до обнуления `a.sessionId`, а в конце успешного `freshContext` вызывать `this.afterWorker(a)` (который запустит и `dispatch()`).

---

#### 5. Неверный расчёт `ctx` у Claude Code вызывает преждевременные переходы в чистый контекст
- **Где:** [runners.ts](file:///D:/CLaudeChats/artel/src/main/runners.ts#L125-L136) (`runClaude`).
- **Что не так:** В событии `m.type === 'result'` контекст вычисляется из `const last = (u.iterations || []).slice(-1)[0] || u` как сумма `input_tokens + cache_read_input_tokens + cache_creation_input_tokens + output_tokens`.
- **Почему:** В `stream-json` у Claude Code CLI поле `m.usage` в `result` — это сумма токенов за **все** запросы к модели внутри запуска, а `u.iterations` при обычных вызовах локальных инструментов отсутствует. Поэтому `last` равен суммарному `u`: уже после 6–8 вызовов `Read`/`Grep` при реальном контексте 25 тыс. токенов сумма `cache_read_input_tokens` переваливает за порог `140` тыс. (`200 * 0.7`), запуская ложный `freshContext` (та же ошибка суммы за шаг, которую недавно исправляли для Codex), тратя ход на памятку и сбрасывая тёплый кэш.
- **Как исправить:** Сохранять `m.message.usage` из последнего полученного за запуск события `m.type === 'assistant'` (usage одного последнего API-запроса) и считать `ctx` по нему, используя `m.usage` из `result` только для `tokens`.

---

#### 6. Со второго хода все агенты Claude теряют системный промпт, `memo` и `teamMemory`, а их prompt-кэш инвалидируется
- **Где:** [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L386) (`leadTurn`, `drainInbox` `#L336`, `runTask` `#L498`, `discuss` `#L543`) и [runners.ts](file:///D:/CLaudeChats/artel/src/main/runners.ts#L81) (`runClaude`).
- **Что не так:** `room.ts` передаёт `system` только когда `!a.sessionId`, а `runClaude` прокидывает `o.system` через `--append-system-prompt`.
- **Почему:** В отличие от `codex` и `agy` (где `o.system` вшивается в первое сообщение пользователя и сохраняется в истории), Claude Code CLI не сохраняет `--append-system-prompt` в файле сессии. Со второго шага (`--resume`) и староста, и исполнитель Claude работают без `leadSystem`/`workerSystem`, правил владения файлами, списка команды, памятки `a.memo` и `teamMemory()`. Кроме того, исчезновение `--append-system-prompt` на 2-м ходу меняет системный префикс и сбрасывает весь prompt-кэш 1-го хода (`cache_creation_input_tokens` оплачивается заново).
- **Как исправить:** Сохранять сформированный при старте сессии `system`-промпт за агентом (сбрасывая его вместе с `sessionId` в `freshContext`) и для `claude` передавать `--append-system-prompt` на каждом запуске, включая `resume`.

---

#### 7. Зависания оркестрации на `leadTurn`/`parseJSON`, пустом или цикличном плане и в `resume()`
- **Где:** [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L381-L481) (`leadTurn`, `handleLead`, `addTask`, `dispatch`), [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L663-L704) (`resume`, `parseJSON`) и [index.ts](file:///D:/CLaudeChats/artel/src/main/index.ts#L94) (`loadRooms`).
- **Что не так:**
  1. В `parseJSON` берётся первый попавшийся блок ```` ``` ```` или срез от первого `{` до последнего `}`; если `leadTurn` получает `!r.ok` или `!j`, он просто выходит без обработки текущей фазы/задачи.
  2. `handleLead` при `kind === 'plan'` переводит комнату в `phase = 'working'` даже при пустом `tasks: []`, а `dispatch` не защищён от циклов/самоссылок в `t.after`.
  3. В `loadRooms` при перезапуске приложения не ставится `room.paused = true` для `phase === 'discuss'`.
  4. В `resume()` не обработана фаза `phase === 'final'`, а при возобновлении после паузы по лимиту ходов (`turn >= max`) не увеличивается `room.max`.
- **Почему:**
  1. Если староста в ревью вставил пример кода ```` ```ts ... { ... } ``` ```` перед JSON-блоком, или написал `{файл}` в преамбуле, или шаг был прерван — в `planning` бесконечно крутится «Староста готовится», в `review` задача навсегда застревает «на проверке» (блокируя весь план), в `final` комната никогда не переходит в `done` и не гасит `watchTimer`.
  2. При `tasks: []` или цикле `t1 ↔ t2` в `after` комната вечно висит в `working` с нулём активных процессов.
  3. После перезапуска на `discuss` горит индикатор работы без кнопки «Продолжить», на `final` кнопка «Продолжить» ничего не делает, а после лимита ходов первый же шаг в `resume()` снова ставит комнату на паузу.
- **Как исправить:** В `parseJSON` искать JSON с последнего fenced-блока и проверять сбалансированные `{...}` с конца строки; в `leadTurn` при `!j`/`!r.ok` делать один ретрай за валидным JSON, а при неудаче ставить паузу; при `tasks.length === 0` ставить `phase = 'idle'`; валидировать граф `after` на циклы в `addTask`; добавить `'discuss'` в `loadRooms`, а в `resume()` запускать финальную проверку при `phase === 'final'` и прибавлять запас к `room.max`, если `turn >= max`.

---

### Серьёзные (утечки процессов, порча данных, ошибки разбора потоков, XSS)

#### 8. Утечка дерева подпроцессов, отсутствие таймаутов и неперехваченный `error` на `stdin`
- **Где:** [runners.ts](file:///D:/CLaudeChats/artel/src/main/runners.ts#L48-L52) (`killTree`), `runClaude` (`#L88-L147`), `runAgy` (`#L171-L220`), `runCodex` (`#L235-L284`).
- **Что не так:**
  1. На macOS/Linux `killTree` шлёт `SIGTERM` только самому процессу (без `detached: true` и `-p.pid`) и не добивает `SIGKILL`.
  2. У `runClaude` и `runCodex` нет таймаута выполнения.
  3. На `p.stdin` не навешан обработчик `'error'` перед `p.stdin!.write(...)`, а буфер `err` из `stderr` растёт без ограничений (хотя читается только `.slice(-400)`).
- **Почему:** На Unix дочерние процессы агента (тесты, сборщики, серверы) остаются сиротами и держат открытыми унаследованные пайпы `stdout`/`stderr`, из-за чего событие `close` не приходит и `run.done` висит вечно; зависший `claude`/`codex` навсегда блокирует слот в `runs` или `leadChain`; при мгновенном сбое старта CLI запись в `p.stdin` вызывает необработанный `EPIPE` в main-процессе.
- **Как исправить:** Добавить `p.stdin?.on('error', () => {})`, обрезать `err` до последних 4 КБ на лету, ввести общий таймер на шаг, а на Unix запускать с `detached: true` и убивать группу `-p.pid` с fallback на `SIGKILL` через 3–5 с.

---

#### 9. «Воскрешение» удалённых чатов на диске, потеря сохранения при выходе и синхронная заморозка старта
- **Где:** [index.ts](file:///D:/CLaudeChats/artel/src/main/index.ts#L37-L54) (`saveRoom`, `pushRoom`), `env` (`#L177`), `deleteRoom` (`#L266-L271`), `window-all-closed` (`#L336-L339`), [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L685-L688) (`dispose`) и [bin.ts](file:///D:/CLaudeChats/artel/src/main/bin.ts#L105-L112) (`version`).
- **Что не так:**
  1. `deleteRoom` не отменяет `saveTimers.get(id)` и `sendTimers.get(id)`, а `RoomEngine.dispose()` не блокирует последующие вызовы `changed()`.
  2. При `window-all-closed` сразу вызывается `app.quit()`, не дожидаясь 600-мс таймеров `saveTimers`.
  3. Хендлер `env` при старте синхронно запускает `execFileSync(..., '--version', { timeout: 20000 })` для Claude и Codex в main-процессе.
- **Почему:** После удаления комнаты активный `saveTimer` или завершившийся через 50 мс убитый процесс (`run.done.then` → `this.changed()` → `saveRoom()`) заново создаёт удалённый `id.json` на диске; при выходе теряются изменения последних 600 мс; холодный запуск двух CLI под антивирусом замораживает окно Electron до 40 с.
- **Как исправить:** В `deleteRoom` очищать `saveTimers`/`sendTimers`, в `RoomEngine` завести флаг `disposed` и проверять его в `changed()`, перед выходом синхронно сбрасывать отложенные `saveTimers`, а `version()` сделать асинхронным через `execFile`.

---

#### 10. Неэкранированный HTML (XSS) в моделях/усилиях и поломка кода и `@староста` в `rich()`
- **Где:** [main.ts](file:///D:/CLaudeChats/artel/src/renderer/main.ts#L68-L75) (`rich`), `showHC` (`#L346`), `renderDrawer` (`#L414`, `#L426-L430`), `ui.computers` (`#L667-L670`).
- **Что не так:**
  1. Строка модели `m` (`env.codexModel` из `~/.codex/config.toml` или `a.model`) и `effLabel(a.effort)` вставляются в `innerHTML` и внутрь атрибутов без `esc()`.
  2. В `rich()` правила инлайн-кода, `**жирного**`, `@упоминаний` и замены `\n` → `<br>` прогоняются уже после вставки `<pre class="code">...</pre>` по всей строке, а для старосты стоит регексп `/@(староста|lead)\b/gi`.
- **Почему:**
  1. Спецсимволы или теги в имени модели из `config.toml`/JSON комнаты ломают вёрстку и ведут к инъекции HTML.
  2. Внутри `<pre>` ломается код с `` `${x}` ``, `a ** b`, `@claude` и лишними `<br>`; а `\b` в JS работает только для ASCII `[A-Za-z0-9_]`, поэтому после кириллической `'а'` в `@староста: ...` или `@староста ` граница `\b` никогда не срабатывает.
- **Как исправить:** Экранировать `model` и `effLabel(a.effort)` через `esc()`. В `rich()` выносить блоки ```` ``` ```` во временные маркеры до инлайн-замен и `<br>`, а упоминание заменить на `/@(староста|lead)(?=$|[^\p{L}\p{N}_])/giu`.

---

#### 11. Неверный разбор потока Antigravity (пустые diff, переполнение лога `thinking_delta`, `search_web`) и синхронное чтение всех сессий Codex
- **Где:** [runners.ts](file:///D:/CLaudeChats/artel/src/main/runners.ts#L153-L162) (`agyTool`), `runAgy` (`#L188-L205`), [bin.ts](file:///D:/CLaudeChats/artel/src/main/bin.ts#L55-L103) (`codexLimits`, `codexContext`) и [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L277-L281) (`launch`).
- **Что не так:**
  1. `agyTool` ищет устаревшие поля `TargetContent`, `ReplacementContent`, `CodeContent`, тогда как `edit_file` и `write_file` у `agy` передают `Target`, `Replacement` и `Content`; инструмент `search_web` с параметром `p.query` попадает под `/search/` раньше проверки веб-поиска и превращается в локальный `Grep(search_web)`.
  2. В `runAgy` каждый чанк `s.thinking_delta` сразу шлётся как отдельное событие `think`, в отличие от буферизуемого `text_delta`.
  3. `codexLimits` и `codexContext` синхронно обходят все папки `~/.codex/sessions` с самых старых годов и читают многомегабайтные `.jsonl` целиком в память (`readFileSync`), игнорируя `process.env.CODEX_HOME`, а `launch` для Codex не имеет fallback на `r.ctx`, если `codexContext` вернул `null`.
- **Почему:**
  1. У Antigravity вообще не работают карточки diff (`makeDiff` всегда возвращает `undefined`).
  2. Поток мелких `thinking_delta` за несколько секунд забивает кольцевой буфер `room.raw[a.id]` на 300 элементов (вытесняя реальный лог инструментов) и спамит `changed()`/`saveRoom()`.
  3. Большой архив сессий Codex фризит главный поток Electron на каждом шаге, а при заданном `CODEX_HOME` счётчик контекста Codex перестаёт обновляться.
- **Как исправить:** В `agyTool` читать `p?.Target`, `p?.Replacement`, `p?.Content` и обрабатывать `/search_web|web_search/` с `p?.query || p?.Query` отдельно от `Grep`; в `runAgy` буферизовать `thinking_delta` по `step_index` до `state === 'DONE'`; в `bin.ts` учитывать `CODEX_HOME`, идти по датам в обратном порядке и читать только последние ~16 КБ файла с конца, добавив в `room.ts` fallback на `r.ctx`.

---

### Средние (логика сообщений, личных чатов, дозорного и лишний расход токенов)

#### 12. Ошибки в `userMessage`, `afterWorker` и изоляции личного чата (`openDM`)
- **Где:** [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L525-L532) (`afterWorker`), `userMessage` (`#L624-L654`) и [index.ts](file:///D:/CLaudeChats/artel/src/main/index.ts#L252-L265) (`openDM`).
- **Что не так:**
  1. В `userMessage` без `@имени` при `interrupt = true` убивается процесс `lead` (прерывая ревью и вешая проверяемую задачу), а при `interrupt = false` `setTimeout(mark, 400)` ставит отметку «прочитал» через 400 мс, пока сообщение ещё ждёт в `inbox`.
  2. `afterWorker` после любого ответа из `inbox` безусловно переводит `blocked`-задачу агента (даже после ошибки `!r.ok` или отказа владельца в `permission(id, false)`) сразу в `'review'` с пустым отчётом.
  3. `openDM` копирует массив `allowed` по ссылке (`{ ...a }`) и переносит командный `ctx` в пустую сессию; в личном чате агент запускается с правами записи в общую папку проекта (а первый `--fork-session` у Claude читает файл командной сессии параллельно с записью в него командного агента), и два сообщения подряд в поллинге `wait()` запускают два параллельных `launch`.
- **Почему:** Побочный диалог отправляет несделанную задачу на приёмку старосте, а параллельный личный чат меняет состояние и файлы командного чата.
- **Как исправить:** Клонировать `allowed: [...a.allowed]` и обнулять `ctx` при `!fork` в `openDM`, перевести личный чат на очередь `inbox` и режим read-only по умолчанию, вызывать `mark()` внутри `drainInbox` при реальном извлечении сообщения, а `blocked`-задачу возвращать в `runTask` вместо прямого перевода в `review`.

---

#### 13. Слепая зона `checkOwnership` вне активной задачи и самоотключение `watchCheck` после 400 событий
- **Где:** [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L87-L90) (`tl`), `checkOwnership` (`#L183-L201`), `watchCheck` (`#L574-L580`).
- **Что не так:**
  1. `checkOwnership` выходит по `if (!mine) return`, если у агента нет задачи в статусе `'work'`, и не дедуплицирует предупреждения в рамках одного запуска.
  2. `watchCheck` проверяет активность условием `const edits = this.room.tl.filter(e => e.k === 'edit' || e.k === 'run').length; if (edits === this.watchSeenEdits) return`.
- **Почему:**
  1. Агент, отвечающий на сообщение из `inbox` без активной задачи `work`, может править файлы чужих задач без реакции дозорного; а при серии правок чужого файла в одном шаге дозорный спамит одинаковыми сообщениями в чат и `inbox`.
  2. Массив `room.tl` обрезается до 400 элементов: когда лента заполнилась и новые события `edit`/`run` вытесняют старые `edit`/`run` (особенно при зацикливании команд), `.length` перестаёт меняться и дозорный навсегда замолкает.
- **Как исправить:** В `checkOwnership` проверять захват чужих файлов даже при `!mine` и отправлять не более одного предупреждения на файл/запуск; в `watchCheck` запоминать `id` последнего события `edit`/`run` вместо длины отфильтрованного среза.

---

#### 14. Лишний расход токенов: `--mode plan` у `agy` в памятках/совещаниях, `CLAUDE.md` у дозорного и вызовы инструментов при записи памятки
- **Где:** [runners.ts](file:///D:/CLaudeChats/artel/src/main/runners.ts#L79-L85) (`runClaude`), `runAgy` (`#L165`) и [room.ts](file:///D:/CLaudeChats/artel/src/main/room.ts#L224) (`freshContext`, `discuss` `#L539`).
- **Что не так:**
  1. В `runAgy` флаг `o.readOnly` включает `--mode plan` (применяется в `discuss` и `freshContext`).
  2. В `runClaude` для дозорного (`o.lean`) передаётся `--setting-sources project`, а для `o.light` — `--strict-mcp-config` без пустого `--mcp-config`.
  3. В `freshContext` генерация памятки запускается с доступом к чтению/командам без лимита шагов.
- **Почему:**
  1. В `agy` режим `--mode plan` подставляет системную инструкцию `/plan` с требованием глубокого анализа и записи отдельного план-артефакта на диск без пересказа в ответе — агент тратит десятки тысяч токенов впустую вместо 3 предложений на совещании или памятки из 5 пунктов.
  2. `--setting-sources project` подгружает проектный `CLAUDE.md` в каждый 3-минутный вызов дозорного, а `--strict-mcp-config` без `--mcp-config '{"mcpServers":{}}'` не отключает проектные `.mcp.json`.
  3. Перед сбросом уже переполненной сессии (>70%) агент часто делает дополнительные вызовы `Read`/`git diff`, оплачивая каждый шаг по максимальному контексту.
- **Как исправить:** Не включать `--mode plan` у `agy` для `freshContext` (и короткого `discuss`), в `o.lean` передавать `--setting-sources ""`, в `o.light` добавить `--mcp-config '{"mcpServers":{}}'`, а в `freshContext` ограничивать генерацию памятки одним шагом без вызова инструментов (`--max-turns 1` у Claude и прямой запрет вызовов инструментов в промпте).
