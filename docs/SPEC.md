# Specification

## 1. Flow
1. The user sends or forwards a text or a table file to the bot.
2. Code cleans the text (§3) and sends it to the LLM (§4).
3. The LLM returns JSON: who is mentioned and what is said about each person.
4. Code turns each record into an action (§5) and finds the deal (§6).
5. The bot shows a plan. Unclear people become separate questions (§7).
6. The user presses «Перевести»; in the auto mode the bot does it itself for the people it is fully sure about (§8). Code re-reads each deal, moves it, checks the result and reports.

A text the user types himself (not a lesson, not a problem, not a command) goes first to the talk (§9a): one LLM call says what the user wants. A work message goes on to step 2 as above; a question gets an answer; a correction of the last plan is shown and waits for «Да, так»; a general case goes to the rule writer (§9).

The LLM has no memory. Everything the bot "knows" is in its database and is sent again when needed.

## 2. Input
- Only private chats with Telegram user IDs from `ALLOWED_USER_IDS`. Everyone else gets no answer.
- Text messages, forwarded or typed. Which text goes where (phase 05):
  - a forwarded text or a file → reading (§3, §4);
  - a command (`/…`) → the command;
  - a typed text that starts with «Запомни», «Правило», «Подсказка», or the next text after `/rule` → a lesson (§9);
  - the next typed text after «Что-то не так» or `/problem` → a problem (§7);
  - any other typed text → the talk (§9a). A long typed text that Telegram split is joined first, as below.
- Files `.xlsx` and `.csv`. Another type or a picture → «Не могу прочитать такой файл. Пришлите текст или таблицу Excel.»
- Telegram splits a long pasted text. If a message is ≥ 4000 characters and the next one from the same user comes within 5 seconds, join them.
- Messages of one user are processed one at a time, in order.
- Later, not now: a mailbox as a second input into the same flow.

## 3. Cleaning before the LLM
- NFKC. Inside words that contain Cyrillic, replace look-alike Latin letters with Cyrillic (a real message had a Latin «A» in a first name).
- Phones → `[ТЕЛ1]`, `[ТЕЛ2]`… Put them back after the answer. Formats seen: `+79990000000`, `8(999)000-00-00`, two phones for one person.
- Remove full dates `ДД.ММ.ГГГГ` (birth dates are not used). Keep dates written in words.
- Remove brackets with criminal-code articles, for example `(Ст.000 ч.1)`, `(000ч1)`.
- E-mails → `[почта]`.
- Tables → text: first line `Таблица из файла:`, then one line per row, cells joined with ` | `, empty cell = `(пусто)`, fully empty rows and columns dropped, a row with one filled cell = just that value. Drop columns whose header has «возраст», «гражданство» or «дата рождения».
- Read every visible sheet. Merged cells count once.
- Rows that are not people: a row with an e-mail (unless the column is for e-mails) and a name with an all-capitals word of 2–4 letters («КА Ромашка», «ООО …»). In the «Отчет о работе операторов подбора» such a row names the source of the people below it. A name typed fully in capitals is still a person.

## 4. LLM
- `POST https://ai.api.cloud.yandex.net/v1/chat/completions`
- Headers: `Authorization: Api-Key <key>`, `OpenAI-Project: <folder>`, `x-folder-id: <folder>`, `x-data-logging-enabled: false`. The last one is mandatory: the text has personal data.
- Model `gpt://<folder>/qwen4-35b-a3b`; fallback `gpt://<folder>/deepseek-v4.1-flash`. `temperature` 0, `max_tokens` 8000, `response_format` = strict json_schema.
- System message: `docs/llm/prompt.txt`. User message: `Сообщение:\n` + cleaned text. Schema: `docs/llm/schema.json`. Both were tested on 19 cases with 100 % correct actions. Do not reword the prompt without a reason.
- Timeout 60 s. Network error, 429 or 5xx → 2 retries, then the fallback model, then a text with the reason (§7). Nothing is lost silently.

**Check the answer. The model can be wrong:**
- Validate against the schema. Invalid → one more try, then the fallback.
- Every word of `fio` must be in the source text (a table may split a name into several columns, so check word by word). If not, drop the record and ask about that message.
- A phone label must exist in this message.
- For tables, every row with a person must give a record. A missing row → one more try, then a question with that row.
- A sheet with more than 40 people goes in parts of 40, one request per part. Every part repeats the rows up to and including the header. The user gets one plan for the whole file.
- `evidence` is often not a literal quote. Never show it. Show the original block or row.

## 5. Record → action
Stages of pipeline 0: `5` ПРИГЛАШЕН, `6` ЕДЕТ, `7` ОФОРМЛЕН, `9` УСЛОВИЯ, `14` НЕ ОФОРМЛЕН, `16` ОТКАЗ, `WON` РАБОТАЕТ, `LOSE` НЕ РАБОТАЕТ. At the start read `crm.status.list` (`ENTITY_ID = DEAL_STAGE`) and compare the names. If they differ, do not move anything and say so.

| event | stage | office filter |
| --- | --- | --- |
| `departure` | ОФОРМЛЕН | АВТОБУС |
| `sp_assigned` | ОФОРМЛЕН | 3_МСК |
| `list_sent` | ОФОРМЛЕН | 1_ |
| `list_reserve` | НЕ ОФОРМЛЕН | 1_ |
| `no_show` | НЕ ОФОРМЛЕН | any |
| `left`, shifts < 5 | НЕ РАБОТАЕТ | 3_МСК |
| `left`, shifts ≥ 5 or null | ask | |
| `adaptation` | РАБОТАЕТ | any |
| `set_registered` / `set_not_registered` / `set_working` / `set_not_working` | ОФОРМЛЕН / НЕ ОФОРМЛЕН / РАБОТАЕТ / НЕ РАБОТАЕТ | offices from the record, else any |
| `transfer` | nothing, mention in the plan | |
| `refused`, `unknown` | ask | |

- Offices in the record replace the default filter. Several offices = any of them.
- One person with different results in one message → ask. The same result twice → one action.
- An empty status in the «Отчет о работе операторов подбора» table does **not** mean РАБОТАЕТ. The prompt returns `unknown` for it, so the bot asks.
- **One more office, by an answer of the user.** The question «Сделка есть, но не там, где я искал: офис 1_.» (§6) is asked, the user chooses the deal and the result is shown. Then the bot offers to remember the office, if the offices came from this table or from a rule of the user (not from the message) and the office of the chosen deal passes one of the filters АВТОБУС, 2_МСК, 3_МСК, 2_СПБ, 1_ (the first that passes is taken). «Всегда так» for a row of this table → a setting «extra office» for this event (§10): the filter is added to the offices of the row. For a rule of the user → the filter is added to the offices of the rule. A row with "any" office never gets this offer. Offices named in the message still replace all of them.
- **A rule of the user (§9) is stronger than this table.** If the record has the number of an active rule, the action of the rule replaces the action of `event`: a stage with the offices of the rule (empty = any), «ничего не делаю по правилу N» in «Без изменений», or a question. Offices in the record replace the offices of the rule too. A number that is not an active rule → ask. Different results for one person → ask, as above.

## 6. Finding the deal
The portal of the incoming webhook (`BITRIX_WEBHOOK_URL`), with the `crm` scope only. The repository names no portal: links to deals take the address of the webhook.

**Fields**
- Office: `UF_CRM_1605219022` (list). Known IDs: 7062 АВТОБУС, 6984 2_МСК_м.Тульская, 7064 2_СПБ_м.Лиговский, 6982 3_МСК_м.Таганская, 7144 1_МСК_м. Пролетарская. Read the list from `crm.deal.fields` at the start. Filters: `2_МСК`, `3_МСК`, `2_СПБ` by name; `1_` = all offices whose name has `1_` not preceded by another digit.
- Date: `UF_CRM_1605219332`.
- Applicants 2–6 («Соискатель»): `UF_CRM_1620649790`, `UF_CRM_1620649802`, `UF_CRM_1620649816`, `UF_CRM_1680943089`, `UF_CRM_1680943106`.

**Search for the person.** Through contacts, then their deals with `CATEGORY_ID = 0`. Never search inside a text over all contacts or all deals (a `%` filter alone): it takes seconds. Case and Е/Ё do not matter for the search.
1. First:
   - by phone (`crm.duplicate.findbycomm`), if the message has one;
   - `=%LAST_NAME` starts with the last name + `%NAME` has the first name; the same with the two fields swapped;
   - the full name in the NAME field: `=%NAME` starts with «Фамилия», «Имя Фамилия», «Имя Отчество Фамилия». A last name of up to 3 letters is searched as «Фамилия Имя»;
   - a hyphenated last name by each part, in the NAME field also whole: with a hyphen, with a space and in one word.
2. Only if there is no suitable deal yet:
   - the last name alone (`=%LAST_NAME`, up to 3 letters exactly), for namesakes;
   - `NAME` + `SECOND_NAME` exactly equal to the first name and the patronymic, and `=%NAME` starts with «Имя Отчество». This also finds cards with spaces or invisible characters before the last name. More than 500 cards → skip this search.
   A full match found here is the person, as in step 1.
3. If there is still no deal: deals of the last 180 days where an applicant field has this person (`%UF_CRM_…` + `>=DATE_CREATE`). To ОФОРМЛЕН and НЕ ОФОРМЛЕН only deals in stages 5, 6 and the target one. Then that shared deal is the one to move, and the plan says so. If its main person is not in the same message → ask: «Перевести всё равно» / «Пропустить».
4. If nothing is found at all: the cards of step 2 whose last name looks like a typo of the same one. This is always a question, deals of any office are shown.
   If none of these cards has a deal that can leave its stage, there is no question and nothing is moved, but the person is not «не нашёл сделку: такого человека в CRM нет»: «Без изменений» says what is true about the card with the newest deal, as for a sure person («уже …», the deals in other stages, «не нашёл сделку»), and ends with the name of the card: «(в CRM: …)».

**A word instead of the last name.** Some cards have a word in capitals in the «Фамилия» field («ОТКАЗ», «КОРЗИНА») and the whole name in «Имя»: «ОТКАЗ | Петренко Олег Игоревич».
- Such a card: the «Фамилия» field is one word of 4 or more letters, all in capitals, that is not a word of the person's name, and the rest of the card («Имя» + «Отчество») is a full match with the person.
- The user has not answered about this word yet: the card is left out of the search. If the search without such cards ends with «не нашёл сделку: такого человека в CRM нет», «не нашёл сделку в …» or «не нашёл сделку», the bot asks «…: это тот же человек?» (§7). If it ends with a deal to move, «уже в этой стадии» or another question, the card is not mentioned.
- «Да, и всегда считать так» → a setting (§10): the word is not counted, such a card is compared by the rest of its name. «Нет, такие карточки не трогать» → a setting: cards with this word are never used. «Да, только сейчас» → the card is the person for this search only. After each of the three the search runs again at once.
- A card with the same phone as in the message is the person without a question, as before («в CRM: …» in the plan), unless the user said not to touch cards with this word.
- With a setting the question is not asked. Everything after that is the usual search: stages, office, date, applicants, shared deals. No answer switches a check off.
- Settings are applied by code. The LLM never sees them.

**Comparing names.** Ё = Е, case, extra spaces, invisible characters and word order do not matter. The patronymic may be missing on either side. A hyphen, a space or nothing between the parts of a double name is the same: «Аль-Варис» = «Аль Варис» = «Альварис».
- Full match → the person.
- Same phone and a similar name (a typo, Наталья/Наталия, Елена/Алена) → the person, and the plan shows «в CRM: …».
- Same last name but another first name or patronymic, without a phone match → ask.
- Only a half of a double name is the same («Аль-Варис Камелия» and «Варис Камелия») → ask.
- Several different people fit → ask.
- A different phone in CRM with a full name match → still the person, mention it in the plan. No phone in CRM is fine.

**Choosing the deal.** Only deals with office and date filled, and the office passes the filter.
- To ОФОРМЛЕН and НЕ ОФОРМЛЕН: only from stages 5 and 6. Deals in other stages are not candidates and not duplicates.
- To РАБОТАЕТ and НЕ РАБОТАЕТ: from any stage.
- Exactly one → into the plan. More than one → a question with the deals to choose from.
- None, but a matching deal is already in the target stage → «уже в этой стадии».
- None, but there is a deal with another office → a question with that deal.
- None at all → say why. No card of this person and no similar card of step 4 → «не нашёл сделку: такого человека в CRM нет». There are deals with office and date, but in other stages → «не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: …» with the newest 3 of them. Else «не нашёл сделку». Do not mention deals without office and date.

**Applicants check, before every move.** For each name in applicants 2–6 of the deal:
- it is among the names from the user's messages (current and earlier, table `people_seen`) → ok;
- else it has an own deal with office and date, the same office and a date within 3 days → ok, mention it;
- else → do not move, ask: «Перевести всё равно» / «Пропустить», with the applicant's name and deal.

The applicant is never moved together with the main person. Only people named in the message are moved.

**Bitrix limits.** The limit of requests is shared with the re.Lab app: Bitrix24 counts them per pair "IP address, portal".
- One request at a time, at most one per 2 seconds, always `batch` with at most 20 commands of one message.
- Timeout 60 s. After a timeout the batch is split in two, each half is sent once, then give up. The same batch is never repeated: Bitrix24 goes on with the old one.
- `QUERY_LIMIT_EXCEEDED`, 5xx and network errors → wait 10, 20, 40 s, then give up. `OPERATION_TIME_LIMIT` → give up at once.
- A failed message leaves no commands in the queue. One message may take at most 3 minutes of Bitrix24 work.

## 7. What the user sees
While the bot works, the user sees one status message. It is sent at once and edited, at most once in 2 seconds:
- «⏳ В очереди…» while an earlier message is in work;
- «⏳ Читаю сообщение…», for a file «⏳ Читаю таблицу…»;
- «⏳ Людей: 8. Ищу сделки: 3 из 8…», also after a button that needs a search;
- for a lesson (§9): «⏳ Разбираю правило…», then «⏳ Проверяю на прошлых сообщениях: 3 из 15…»;
- for a move (§8): «⏳ Перевожу сделки: 3…», for «Вернуть как было»: «⏳ Возвращаю сделки: 3…». After «Перевести» the plan message itself shows it and then becomes the result.

At the end the same message becomes the plan (its first part), the question or the error text. If the last edit fails, the answer is a new message. After a restart the same message goes on.

One plan message per input. Max 4096 characters per message, split between people.

```
Переведу 3, вопросов: 1

ОФОРМЛЕН
1. Петренко Олег Игоревич
   АВТОБУС, сейчас ПРИГЛАШЕН · сделка
2. Сидорчук Анна Львовна
   АВТОБУС, сейчас ЕДЕТ · сделка

НЕ ОФОРМЛЕН
3. Крылов Семён Андреевич
   2_МСК, сейчас ПРИГЛАШЕН · сделка

Без изменений
Зорин Глеб: уже ОФОРМЛЕН
Белов Иван Юрьевич: не нашёл сделку: такого человека в CRM нет

Режим: по кнопке.
```
- «сделка» is a link `https://<portal of the webhook>/crm/deal/details/<id>/`.
- The last line says the mode: «Режим: по кнопке.», «Режим: авто.», and with `MOVES_ENABLED=false` «Пробный режим: сделки не двигаю.»
- Every plan, also the small one after an answer, has the buttons under its last message: «Перевести 3» (only with `MOVES_ENABLED=true` and when there is somebody to move) and «Что-то не так» (see «Problems, settings and the report» below). After a move the buttons are those of the result (§8).
- Later, not now: «Убрать кого-то» (the numbered people as toggles) and «Отмена».

A question is a separate message: the name, the original block, why the bot asks, and buttons.
```
Лужин Пётр Ильич: что сделать?
> Лужин Пётр Ильич
> Кюне 33 смены (УРГАНТ)
Не понял, что с человеком: об этом не сказано или сказано противоречиво.
```
- The quote is about the person of the question. When a block is a list where every person has an own status on the line, only the lines of this person are quoted, without the rest of the list and a pasted header:
  - a line belongs to the person if it has their last name (case and Ё/Е do not matter); when two people of the block have one last name, the line with the whole name;
  - only these lines are quoted if each of them has other words than the name, phones and dates, another line of the block has the last name of another person of the message, and every line of the block is a line of some person of the message or a header pasted from Telegram («Petrenko, [Dec 18, 2026 at 12:36:40 PM]:»). A line of nobody («… выезд», a city) is common to the people above it;
  - else the whole block: names followed by one common line («… выезд»), one person in a block.
  This changes only the quote and the lesson after «Всегда так» (§9). The LLM, the search and the checks of §6 get the whole text as before.
- A table row is quoted with the header of its table, one cell per line, empty cells left out:
  ```
  Кандидат: Петренко Олег Игоревич
  Статус: Направлен на работу
  Вакансия.Позиция.Объект: БКК Подольск
  Причина отправки в резерв: Уровень зарплаты
  ```
  The header is the nearest row above with the same number of cells that is not a person and has no empty cell (the row of a source, «КА Ромашка | …», has as many cells as the rows of its people). No such row → the row as it is, cells joined with ` | `. The same in the lesson after «Всегда так». What goes to the LLM does not change.
- Stage question: «Оформлен», «Не оформлен», «Работает», «Не работает», «Пропустить».
- Deal question: one button per deal (office, date, stage), «Пропустить».
- Every question about a deal («…: какая сделка?», «…: переводить?») says what the bot is going to do. The first line under the quote is «Хочу перевести в <b>НЕ ОФОРМЛЕН</b>.», with a rule of the user «Хочу перевести в <b>РАБОТАЕТ</b>, по правилу 3.» The question «…: что сделать?» has no stage yet and no such line.
- After the answer the bot runs §6 again for this person and shows a small plan with «Перевести».
- After a stage is chosen in a question with the reason «Не понял, что с человеком: об этом не сказано или сказано противоречиво.», one more message: «Делать так всегда, когда написано так же?» with «Только сейчас» / «Всегда так» (§9). «Только сейчас» → «Хорошо, только в этот раз.»

After a move the plan message becomes the result, see «Texts of moving» below.

**Other texts** (`src/messages.ts`, added in phase 01)
- Menu of the bot: `/help` «Как пользоваться», `/rule` «Научить новому», `/rules` «Мои правила», `/wait` «Ждут ОС» (fix round 05b), `/mode` «Режим» (only with `MOVES_ENABLED=true`), `/problem` «Сообщить о проблеме», `/report` «Отчёт». `/help`, `/start` and any unknown command (with `MOVES_ENABLED=false` also `/mode`):
  ```
  Я читаю рабочие сообщения и таблицы, нахожу людей в Битрикс24 и показываю, какие сделки перевёл бы.

  Что прислать
  • сообщение из рабочей группы: перешлите или скопируйте
  • таблицу Excel или CSV
  • короткую команду: «Петренко Олег мск2 не оформлен»

  Что я отвечу
  • план: кого и в какую стадию
  • вопросы, если что-то непонятно: нажмите кнопку под вопросом

  Можно писать мне обычными словами: спросить про последний план, поправить его или объяснить, как делать.

  Как научить новому
  • напишите «Запомни: …» или нажмите /rule
  • после ответа на вопрос нажмите «Всегда так»
  • свои правила: /rules

  Если что-то не так
  • нажмите «Что-то не так» под планом и напишите, что именно
  • или напишите /problem

  Сейчас пробный режим: сделки я не двигаю.
  Картинки, PDF и Word пока не читаю.
  ```
  With `MOVES_ENABLED=true` the first line is the mode, «Режим: по кнопке.» or «Режим: авто.», then an empty line; the first sentence ends with «… нахожу людей в Битрикс24 и перевожу их сделки в нужную стадию.»; instead of the trial line: «Сменить режим: /mode».
- No people to move and no questions: the first line of the plan is «Переводить нечего.»
- No people: «Не нашёл в сообщении людей.» For a text typed by the user that the talk sent to reading (§9a) and that has no people:
  ```
  Не понял это сообщение: людей в нём не нашёл.
  • рабочее сообщение или таблицу просто перешлите мне
  • научить новому: /rule
  • сообщить об ошибке: /problem
  ```
- File with a caption: «Подпись к файлу не читаю. Если она важна, пришлите её отдельным сообщением.»
- No answer from the LLM: 401, 402, 403 → «Нейросеть не принимает запрос. Проверьте ключ и баланс в Yandex Cloud.»; 429 after all tries → «Слишком много запросов к нейросети. Попробуйте через несколько минут.»; everything else → «Нейросеть сейчас не отвечает. Попробуйте позже.» If the two models failed differently, the first reason of this list wins.
- Bitrix24 answers 401, 403 or says that the webhook is wrong or has no rights: «Битрикс24 не принимает вебхук бота. Его могли удалить или изменить.»
- The work in Bitrix24 takes more than 3 minutes: «Битрикс24 отвечает слишком медленно. Попробуйте позже.»
- Other Bitrix24 errors: «Битрикс24 сейчас не отвечает. Попробуйте позже.»
- Our own error: «Что-то пошло не так, сообщение не обработано. Пришлите его ещё раз.», after a button: «Что-то пошло не так. Нажмите кнопку ещё раз.»
- Stages or fields differ: «В Битрикс24 изменились стадии или поля: … Сделки не ищу и не двигаю.»
- No deal, in «Без изменений» (fix round 05b, the words of the user): «не нашёл сделку: такого человека в CRM нет» (no card), «не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: АВТОБУС, ОТКАЗ · сделка» (up to 3 deals, separated by «;»), «не нашёл сделку» (a card without a suitable deal). Before 05b they were «не найден в CRM», «нет сделки в ПРИГЛАШЕН или ЕДЕТ, есть: …», «нет подходящей сделки»; plans of those days are read with both. The journal keeps only the count (`notFound`), so the report counts old and new together.
- The same for a card with a typo in the last name (§6, step 4), with its name at the end: «уже НЕ ОФОРМЛЕН (в CRM: Петренкова Ольга Игоревна)», «не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть: АВТОБУС, ОТКАЗ · сделка (в CRM: …)», «не нашёл сделку (в CRM: …)».
- «Без изменений»: «перевод на другой объект», «сделка с тех пор изменилась, не двигаю», «слишком много однофамильцев в CRM, проверьте сами», «соискатель в сделке: …, она уже в плане» (… is the main contact as written in CRM; when the main person and an applicant of one deal are both in the message, the plan line is the main person's), «та же сделка, что у …, она уже в плане» (two people of the message are the same card).
- Notes in a plan: «в CRM: …», «в CRM другой телефон», «соискатель в сделке: …» (the main contact as written in CRM), «соискатель …: есть своя сделка», «по правилу 3».
- «Без изменений» by a rule: «ничего не делаю по правилу 3».
- **«Ждут ОС»** (fix round 05b). Under the plan of a message (not under the small plans after an answer or a change), after «Без изменений» and before the mode line, the people of the list (§10) who are not in this message:
  ```
  Ждут ОС (с прошлых сообщений): 3
  • Петренко Олег Игоревич, 19.12: не нашёл сделку
  • Сидорчук Анна Львовна, 20.12: вопрос без ответа
  • …
  ```
  The oldest first, at most 10 lines, then «• ещё N»; no section when nobody is left. The date is the Moscow day the person was last seen without a result (for a question: the day it was asked). «не нашёл сделку» is the phrase `no_deal` (it may be worded by the user) for all three forms. `/wait` shows the whole list the same way, with the title «Ждут ОС: 3»; an empty list: «Сейчас никого не жду.» In «Понял так:» a person of the list to be left out: «• Петренко Олег Игоревич: не ждать ОС».
- Question titles: «…: что сделать?», «…: какая сделка?», «…: переводить?», «…: это тот же человек?», «Кто это?».
- The question about a shared deal (the person is only an applicant in the deal of another contact, the main contact is not in the message), under «<ФИО>: переводить?» and the quote:
  ```
  Хочу перевести в <b>ОФОРМЛЕН</b>.
  Лужин Пётр Ильич — дополнительный соискатель в сделке: Петренко Олег Игоревич, своей сделки нет.
  Сделка: <the line of the deal>
  ```
  Names are never declined by code: the main contact is written as it is in CRM, after a colon.
- Reasons: «Не понял, что с человеком: об этом не сказано или сказано противоречиво.» (the LLM said `unknown`: nothing is said, or a status and a reserve reason together), «В сообщении сказано, что человек отказался.», «Покинул вахту, но отработано 5 смен или больше, либо число смен не указано.», «В сообщении о человеке сказано разное.», «Не смог прочитать эту строку таблицы.», «На одну сделку приходится несколько людей с разными стадиями.», «Не понял, о ком здесь речь. Проверьте это сообщение сами.», «Точно такого человека в CRM нет, есть похожие.», «У этого человека нет подходящей сделки, но есть похожие люди.», «В CRM несколько разных людей с таким именем.», «У человека уже есть сделка в этой стадии, но есть и другая.», «У человека несколько подходящих сделок.», «Сделка есть, но не там, где я искал: офис 1_.» (several filters: «… офис 2_МСК или АВТОБУС.»; the office of the found deal is in the line of the deal), «Дополнительный соискатель в чужой сделке, своей сделки нет.» (the reason in the journal; old entries «Это общая сделка, основного в сообщении нет.» are counted under it), «В сделке есть соискатель, которого не было в ваших сообщениях:», «По правилу 3 о таком нужно спросить.», «Нейросеть назвала правило, которого нет.».
- After a press the question shows «Ответ: …». A second press: «Уже отвечено.» A deleted question: «Вопрос устарел, пришлите сообщение ещё раз.»
- Trial mode (`MOVES_ENABLED=false`), the last line of a plan: «Пробный режим: сделки не двигаю.» The same text is the answer to a button of a move pressed in this mode.

**Texts of teaching** (§9, added in phase 02)
- `/rule`, and a lesson with nothing after the keyword:
  ```
  Напишите одним сообщением, чему научить. Например:
  • в таблице статус «вышел на линию» значит работает
  • выезд на Спортмастер это мск2, оформлен
  • в таблицах подрядчика статус стоит в колонке «Итог»
  ```
- The draft, with «Запомнить» / «Отмена»:
  ```
  Понял так:
  если в таблице статус «вышел на линию» → РАБОТАЕТ, любой офис

  На ваших прошлых сообщениях изменилось бы:
  • Петренко Олег: был вопрос → РАБОТАЕТ
  • ещё 2 человека
  ```
  - The rule line: «если … → РАБОТАЕТ, любой офис», «… → ОФОРМЛЕН, офис 2_МСК или АВТОБУС», «… → всегда спрашивать», «… → ничего не делать», «подсказка: …».
  - A changed person: «был вопрос», «было: ОФОРМЛЕН, АВТОБУС», «было: ничего не делать», «не было» → «РАБОТАЕТ», «ОФОРМЛЕН, 2_МСК», «вопрос», «ничего не делать», «не прочитан». A person without a name: «Кто-то».
  - Nothing changes: «На прошлых сообщениях ничего бы не изменилось.»
- «Запомнить» → «Запомнил, это правило 3:», the rule line, «Все правила: /rules» (for a hint «это подсказка 3»). «Отмена» → «Отменено, ничего не сохранил.»
- The bot cannot do it: «Этого я пока не умею: … Добавил в список доработок.», whatever `OWNER_USER_ID` is.
- The lesson is not clear: «Не понял правило: … Ничего не сохранил. Напишите его другими словами.»
- After «Всегда так» the rule has a word of the name of the person: «Не получилось записать правило без имени человека. Напишите его сами: «Запомни: …»»
- Limits: «Уже 40 правил и подсказок, больше нельзя. Выключите или удалите лишние: /rules», «Правило получилось длиннее 300 знаков. Напишите короче.»
- The LLM does not answer during a lesson: the usual text about the LLM and «Правило не сохранено.» Our own error: «Что-то пошло не так, правило не сохранено. Пришлите его ещё раз.»
- `/rules`: one message per rule, «Правило 3» or «Подсказка 3» in bold, «(выключено)» for a switched-off one, then the rule line. Buttons «Выключить» or «Включить», «Удалить». «Удалить» adds «Удалить насовсем?» with «Да, удалить» / «Нет»; then «Правило 3: удалено.» No rules: «Своих правил пока нет. Чтобы научить, нажмите /rule.»
- The last message of `/rules`: «Встроенные правила», one line per row of §5, for example «• в блоке есть слово «выезд» → ОФОРМЛЕН, офис АВТОБУС», «• «Покинул вахту» или «Увольнение», отработано меньше 5 смен → НЕ РАБОТАЕТ, офис 3_МСК; иначе спрошу», «• человек отказался → спрошу», «• перевод с одного объекта на другой → ничего не делаю». Then «Офис, названный в сообщении, важнее офиса из правила. Ваше правило сильнее встроенного.»

**Problems, settings and the report** (added in phase 03)
- «Что-то не так» under a plan and `/problem`: «Напишите одним сообщением, что не так. Я добавлю это в список доработок.» The next text typed by the user (not a forwarded one) is the problem, whatever it starts with: «Записал в список доработок.» The texts do not depend on `OWNER_USER_ID`. A forwarded message, a file or a command ends the waiting. The button stays under the plan. A problem is never read by the LLM and changes nothing.
- To the owner (only with `OWNER_USER_ID`, §11; added in fix round 1 of phase 04), at once, when for another user a lesson or the talk (§9a) ended with «не умею» (`cannot`) or «не понял» (`unclear`), a typed text had no people (`not_understood`), or the user wrote a problem:
  ```
  <first_name>: не умею
  «не пиши Это общая сделка, пиши что ФИО дополнительный соискатель…»
  Ответ бота: Этого я пока не умею: … Добавил в список доработок.
  ```
  The first word is the `first_name` of the user as Telegram gave it last (after a restart, until the user writes again: «Пользователь <id>»), then «не умею», «не понял урок», «не понял сообщение» or «что-то не так». Then the text of the user as typed, cut to 500 characters (for a lesson by «Всегда так»: the quote as the journal keeps it), and for a lesson «Ответ бота: …». Nothing for the owner's own actions. If Telegram refuses (the owner never pressed Start), one log line `owner_error`, no retry; the user's flow goes on.
- The offer of one more office (§5), a separate message under the result, with «Только сейчас» / «Всегда так»: «Для случая «статус «Резерв»» всегда искать и в офисе 3_МСК?» (the words of the case as in «Встроенные правила»), for a rule of the user «Для правила 3 всегда искать и в офисе 3_МСК?» Then «Запомнил: статус «Резерв» → ищу также в офисе 3_МСК. Изменить: /rules», «Запомнил: правило 3 → ищу также в офисе 3_МСК. Изменить: /rules» or «Хорошо, только в этот раз.» The rule was deleted meanwhile: «Правило 3: удалено.»
- A word instead of the last name (§6):
  ```
  Петренко Олег Игоревич: это тот же человек?
  > Петренко Олег Игоревич Резерв
  Хочу перевести в НЕ ОФОРМЛЕН.
  В CRM есть карточка «ОТКАЗ Петренко Олег Игоревич»: в поле «Фамилия» стоит слово «ОТКАЗ».
  ```
  Buttons: «Да, и всегда считать так», «Да, только сейчас», «Нет, такие карточки не трогать», «Пропустить». After the first and the third the result ends with a line: «Запомнил: слово «ОТКАЗ» в фамилии карточки не учитываю. Изменить: /rules» / «Запомнил: карточки со словом «ОТКАЗ» в фамилии не трогаю. Изменить: /rules». When the result is only another question, the line is a message of its own.
- `/rules` shows the settings after the rules and before «Встроенные правила», one message each, with «Удалить» (then «Удалить насовсем?» with «Да, удалить» / «Нет»): «Настройка 5: статус «Резерв» → искать также в офисе 3_МСК», «Настройка 6: слово «ОТКАЗ» в фамилии карточки не учитывать», «Настройка 7: карточки со словом «КОРЗИНА» в фамилии не трогать», «Настройка 8: вместо «не нашёл сделку» писать «сделку не нашёл, уточни по нему ОС»» (fix round 05b; «Удалить» = back to the default). Deleted: «Настройка 5: удалено.» «Встроенные правила» shows the built-in offices only.
- `/report` is for the last 2 days, `/report 7` for 7 (1 to 30; anything else = 2). A day is a Moscow day, today counts. The same text from the command line: `node src/report.ts 7`. Plain text, an empty section is left out, a long list shows the newest 15 and «• ещё N», more than 4096 characters go in several messages. Nothing in the journal: the title and «За это время ничего не было.»
  ```
  Отчёт за 2 дня (18.12–19.12)

  Сообщений: 14, из них таблиц 3. Людей: 96
  В план: 31 · без изменений: 48 · не найдено в CRM: 9 · вопросов: 17
  Переведено: 31 (авто 20) · возвращено: 2 · не удалось: 1
  Сбои: нейросеть 0, Битрикс24 1, другое 0

  Вопросы
  • Не понял, что с человеком: 6. Ответы: Оформлен 2, Пропустить 3, без ответа 1
  • Сделка есть, но не там, где я искал: 4. Ответы: выбрана сделка 3, Пропустить 1

  Правила и настройки
  • 19.12 сохранено правило 3: если … → …
  • 19.12 удалено правило 1: …
  • 19.12 настройка 5: …

  Режим
  • 19.12 включён авторежим
  • 19.12 возвращён режим по кнопке

  Уроки, которые не получились
  • 19.12 «Запомни: если отказался, удали сделку» → не умею: Бот не умеет удалять сделки.
  • 19.12 «Запомни: будь внимательнее» → не понял: …

  Что-то не так
  • 19.12, план на 8 человек: «Хун уже работает, а ты пишешь оформлен»

  Не понял сообщение
  • 19.12 «почему не перевёл вчерашних?»

  О чём спрашивал «не понял, что с человеком»
  • «… [ТЕЛ1]\nТаблоджикс Крекшино 33 смены (КА Ургант)\nМО» → Пропустить
  ```
  - «Ждут ОС: 5 (снято: 3, истекло: 1)» (fix round 05b), after «Переведено», only when the list changed in these days: how many people went into the list, how many left it (a result, an answer, «не ждать»), how many were dropped after 14 days.
  - The line «Переведено» is there only when something was moved or returned in these days. «Переведено» counts the deals found in the new stage after the update, «авто» those of them moved without the button, «не удалось» the deals of a pressed plan that were not moved (changed after the plan, or Bitrix24 failed; a deal tried twice counts twice). The section «Режим» is there when the mode was switched.
  - «Сообщений» are work messages and tables with people. «без изменений» does not count «не найдено в CRM». The numbers are those of the first plan of a message, before the answers.
  - A question is counted by its reason up to the colon. Answers: the label of the button, for a deal «выбрана сделка», else «без ответа».
  - Rules: «сохранено / выключено / включено / удалено / изменено правило 3», «сохранена … подсказка 3», «настройка 5», «удалена настройка 5».
  - A lesson that did not work: «не умею», «не понял», «в правило попало имя человека», «правило слишком длинное», «слишком много правил», «сбой», «отменено», «не подтверждено». A lesson by «Всегда так»: «• 19.12 «Всегда так», РАБОТАЕТ: «…» → не подтверждено».
  - «Что-то не так» without a plan: «• 19.12: «…»».
  - The section «Разговор» (phase 05), after «Не понял сообщение»: «Текстов: 9 · рабочее сообщение 4 · ответ 2 · поправка плана 1 (подтверждено 1) · правило 1 · текст бота 1 (подтверждено 1) · переспросил 1 · не умею 0» (a kind with no texts is left out), then every «не умею» and «переспросил» with the text of the user: «• 19.12 не умею: «…»», «• 19.12 переспросил: «…»».

**Texts of the talk** (§9a, added in phase 05)
- `answer` and `ask`: the `reply` of the LLM as it is, at most 600 characters (a longer one is cut after the last full sentence).
- `cannot` (fix round 05b): «Пока так не умею, записал на доработку.» The `reply` of the LLM stands in front of it («Авторежим включается командой /mode. Пока так не умею, записал на доработку.») only when it adds something: an empty reply, one that starts with «Бот не умеет», «Я не могу» and the like, or one that has the whole text of the user only repeats the request and is left out. A lesson (§9) the bot cannot do keeps its text «Этого я пока не умею: … Добавил в список доработок.»
- A `reply` of `answer`, `ask` or `cannot` that says something was done («перевёл», «переведено», «сохранил», «запомнил», «удалил»; not after «не »), or an empty one of `answer` or `ask`: «Не понял, что сделать. Напишите иначе или нажмите /help.»
- A change of a person who is not in the last plan: «Не нашёл этого человека в последнем плане. Перешлите сообщение про этого человека.»; no plan of the last 24 hours: «План устарел, пришлите сообщение ещё раз.»; two different changes for one person, or none, or «same» without a name: «Не понял, что сделать. Напишите иначе или нажмите /help.»; a name with fewer than two words of letters: «Напишите фамилию и имя, как в CRM.»
- A change, with «Да, так» / «Нет»:
  ```
  Понял так:
  • Петренко Олег Игоревич: РАБОТАЕТ вместо ОФОРМЛЕН
  • Зорин Глеб: ОФОРМЛЕН
  • Белов Иван Юрьевич: не трогать
  ```
  «вместо …» only for a person the plan wants to move. With a name (fix round 05b): «• Петренко Олег Игоревич: искать в CRM как «Петренков Олег Игоревич», ОФОРМЛЕН» (the stage the person will be searched for, with «вместо …» as above), for a person without a stage yet only «• Лужин Пётр Ильич: искать в CRM как «Лужин Петр Ильич»». After a press the message gets «Ответ: Да, так» or «Ответ: Нет»; a second press: «Уже отвечено.» Under «Ответ: Да, так», for a person whose deal is moved already and who is to be left out: «Белов Иван Юрьевич: уже переведено, вернуть можно кнопкой «Вернуть как было» под результатом.»
- **The words of the user** (fix round 05b). The editable phrases, in `src/messages.ts` (`PHRASES`), with their key and placeholders: `not_found` «не нашёл сделку: такого человека в CRM нет», `no_deal` «не нашёл сделку», `other_stages` «не нашёл сделку в ПРИГЛАШЕН или ЕДЕТ, есть:» (the deals follow), `shared` «{fio} — дополнительный соискатель в сделке: {main}, своей сделки нет.», `already` «уже {stage}», `unchanged` «Без изменений», `waiting` «Ждут ОС (с прошлых сообщений)», `unknown` «Не понял, что с человеком: об этом не сказано или сказано противоречиво.», `elsewhere` «Сделка есть, но не там, где я искал: {offices}.», `want` «Хочу перевести в {stage}.» ({stage} is the stage in bold, with «, по правилу 3» after a rule), `nothing_to_move` «Переводить нечего.», `will_move` «Переведу {n}, вопросов: {q}». Nothing else is editable: stage names, numbers, links, names of people, the texts of buttons, help, warnings before a move or a return, the trial and mode lines. The talk gets the list (§9a) and answers `wording` with `phrase` and `text`; a key that is not in the list → «Не понял, что сделать…».
  - Code checks the text: every placeholder of the default stays in it, nothing else in braces, at most 150 characters, no `<` / `>`, not empty. Else: «Не получилось: в тексте должно остаться {fio} и {main}.», «Не получилось: в фигурных скобках можно писать только {fio} и {main}.» (a phrase without placeholders: «Не получилось: в этом тексте не должно быть фигурных скобок.»), «Не получилось: текст длиннее 150 знаков.», «Не получилось: в тексте не должно быть знаков < и >.», «Не получилось: текст пустой.»
  - With «Да, так» / «Нет»: «Понял так: вместо «не нашёл сделку» писать «сделку не нашёл, уточни по нему ОС»», for `not_found`, `no_deal`, `other_stages` with a line «Например: Петренко Олег Игоревич: сделку не нашёл, уточни по нему ОС» when a person of the last plan has this text. «Да, так» → «Ответ: Да, так» and «Изменить или вернуть как было: /rules».
  - The journal and the report keep the reasons of questions in the default words, so that the counts do not depend on the wording.
- A person left out of a plan: the plan messages are edited, «Перевести N» counts again. A message of a long plan that is left over: «План выше.»
- An open question about a person who got a stage or is left out: the question gets «Ответ: НЕ ОФОРМЛЕН» / «Ответ: не трогать», its buttons give «Уже отвечено.»
- After «Да, так» for a stage: the result as after a question (a small plan with «Перевести», a question or «Без изменений»), then for every such person «Петренко Олег Игоревич → РАБОТАЕТ. Делать так всегда, когда написано так же?» with «Только сейчас» / «Всегда так» (§9).

**Texts of moving** (§8, added in phase 04)
- `/mode`: «Сейчас: по кнопке. Я показываю план и жду «Перевести».» with «Включить авторежим»; then «В авторежиме я сам перевожу сделки, в которых полностью уверен, без кнопки. Вопросы задаю как раньше. Включить?» with «Да, включить» / «Нет»; «Сейчас: авторежим. Перевожу сам, если полностью уверен.» with «Вернуть кнопку». The same message is edited.
- The result, in the plan message:
  ```
  Перевёл 3 из 4

  ОФОРМЛЕН
  1. Петренко Олег Игоревич · сделка
  2. Сидорчук Анна Львовна · сделка
     после перевода сделка в стадии РАБОТАЕТ

  Не перевёл
  • Белов Иван Юрьевич: сделка изменилась после плана (сейчас ОФОРМЛЕН) · сделка

  Без изменений
  Зорин Глеб: уже ОФОРМЛЕН

  Режим: по кнопке.
  ```
  - «Перевёл 3 из 4»: moved of those the bot tried. In the auto mode, when everything tried is moved: «Перевёл 5».
  - «Не перевёл»: «сделка изменилась после плана (сейчас ОФОРМЛЕН)» (the deal is gone: «(сделки больше нет)»), «не получилось, сделка осталась в стадии ПРИГЛАШЕН», «не знаю, перевелась ли сделка: Битрикс24 не отвечает». When Bitrix24 failed, the usual text about Bitrix24 is the last line of the message.
  - «Без изменений» of the plan stays in the result.
  - Buttons: «Перевести ещё раз: 2» (the deals that are still in the old stage or unknown), «Перевести 2» (people that wait in the auto mode), «Вернуть как было» (at least one move), «Что-то не так». Three buttons take two rows.
  - A result longer than 4096 characters: the plan message with the button gets its first part, the rest are new messages.
- The auto mode:
  ```
  Перевёл 5

  ОФОРМЛЕН
  1. Петренко Олег Игоревич · сделка

  Проверьте и подтвердите: 2
  1. Зорин Глеб → ОФОРМЛЕН · в CRM: Зорин Глеб Олегович · сделка

  Режим: авто.
  ```
  More than 30 sure deals in one message, the first line above the plan: «Сразу много: 34 сделки. Проверьте и нажмите «Перевести».»
- Toasts: «План устарел, пришлите сообщение ещё раз.», «Уже перевожу.», «Уже переведено.», «Уже возвращаю.», «Уже возвращено.», «Прошло больше суток, вернуть уже нельзя.»
- «Вернуть как было», a new message: «Вернуть 3 сделки в прежние стадии? Роботы Битрикс24 на этих стадиях могут сработать ещё раз.» with «Да, вернуть» / «Нет». «Нет» → «Хорошо, не возвращаю.» «Да, вернуть» → the same message becomes «Вернул 2 из 3.», then a line for each deal that was not returned: «• Белов Иван Юрьевич: уже в другой стадии (РАБОТАЕТ) · сделка», «… не получилось, сделка осталась в стадии ОФОРМЛЕН · сделка», «… не знаю, вернулась ли сделка: Битрикс24 не отвечает · сделка».

## 8. Moving
This is the only place where the bot writes to Bitrix24. **The only write is `crm.deal.update` with the single field `STAGE_ID`.** The queue of requests refuses any other method and any other field, whoever asks.

**Two switches**
- `MOVES_ENABLED` in the environment is the owner's switch. `false` (default): the bot shows plans and moves nothing; there is no «Перевести» and no `/mode`, and the queue refuses every write.
- With `MOVES_ENABLED=true` the mode is one value in the database for all allowed users: `button` (default) or `auto`. The user switches it with `/mode`; the auto mode is asked about once more before it is switched on.

**A plan** keeps for every item: the deal id, the stage, office, date and applicants of the deal as they were read, the target stage, the rule, the notes, and after a move the result. Its state: `new`, `moving`, `done`.

**«Перевести»**
1. A plan older than 24 hours is not executed: «План устарел, пришлите сообщение ещё раз.»
2. One press only. A second press, a repeated Telegram update or a press while moving only shows «Уже перевожу.» / «Уже переведено.»
3. Every deal is read again. If its stage, office, date or applicants differ from what the plan keeps, it is not moved: «сделка изменилась после плана (сейчас …)». This is final for this plan.
4. For the rest a row is written to `moves`, then `crm.deal.update` goes through the same queue as the reads (§6): one request at a time, at most one per 2 seconds, `batch` with at most 20 commands. Writes travel in their own batches.
5. **A write is sent once.** No retry, no half of the batch after a timeout, whatever the error. Then the deals are read again: in the target stage → moved; in a third stage → moved, with «после перевода сделка в стадии …» (a robot of Bitrix24 may have moved it on); still in the old stage → not moved.
6. After a timeout or an error the bot reads the deals and reports what is true. Deals still in the old stage get «Перевести ещё раз: N»: a new press, a new update. If Bitrix24 does not answer even the reading, the bot says that it does not know; the next press reads first and sends an update only to the deals that are still in the old stage.
7. The plan message becomes the result (§7).
8. A restart while a plan is `moving`: at the start the bot reads the deals whose update was written to `moves` and writes the result from what is true. It sends no update. The same for «Вернуть как было».

**«Вернуть как было»**, under a result with at least one move, for 24 hours after the move.
- A question first (§7). «Да, вернуть»: every moved deal of the plan is read; still in the stage the bot set → `crm.deal.update` back to the old stage, once, and read again; in another stage → not touched.
- One press only. If a return failed or is unknown, the button works again for those deals.

**The auto mode**
- Moved at once: only an item with no note in the plan except «по правилу N». Any other note (the name in CRM differs, another phone in CRM, a shared deal, an applicant with an own deal) → the item waits for the button.
- At most 30 such deals of one message. More → nothing is moved without the button.
- The steps are those of «Перевести», the deals are read again before the update.
- Questions are asked as in the button mode. The result of an answer follows the same rule. The result of an answer that becomes a setting («Да, и всегда считать так», «Нет, такие карточки не трогать») always waits for the button.
- A lesson, the preview of a rule and `/rules` never call Bitrix24.

**`moves`**: every update that was sent: plan, deal, old stage, new stage, who, when, by button or auto, the result (`sent` until the deal is read again, `moved`, `moved_on`, `not_moved`), and for «Вернуть как было» `returned`, `not_returned` or `other_stage` with its time. No names. The owner reads it with `node src/moves.ts [how many]`.

## 9. The user teaches the bot
The LLM has no memory. What the user teaches is stored as rules and sent to the LLM with every message. **A rule never moves anything by itself and never bypasses the checks of §6.** The LLM only says which rule it recognised, code applies the action (§5).

**A rule**
- `when`: free Russian text, what must be written about the person. Only the LLM reads it. One line, at most 300 characters.
- `action`: exactly one of ОФОРМЛЕН / НЕ ОФОРМЛЕН / РАБОТАЕТ / НЕ РАБОТАЕТ, do nothing, always ask.
- `offices`: for a move, a list of the office filters of §5, empty = any office. Offices named in the message win.
- A number that never changes and is never given to another rule, who created it, when, the state: on, off, deleted. A deleted rule stays in the table.

**A reading hint** is a text without an action («в таблицах подрядчика статус стоит в колонке "Итог"»). It helps the LLM to read and decides nothing.

At most 40 active rules and hints together. Rules are shared by all allowed users. Every change is logged with ids only.

**In the request to the LLM (§4)**
- Without active rules the request is byte for byte the one of phase 01 (a test compares it with `tests/fixtures/llm-request-phase01.txt`).
- With rules: the section «Правила пользователя» is put into the system message before the examples (before «Пример 1»), not at the end: a section after the examples weakens what stands before them (measured on the real model). It has: how to fill the field `rule`, «Правила:» with `<number>. <when>`, «Подсказки:» with `- <text>`, each only when it has lines. Hints have no numbers there, so the model cannot return one.
- In the same request every record of the examples of the prompt gets `"rule":null`. The schema gets one more required field `rule`: integer or null. The other fields are filled as without rules.
- The section says that the texts of rules and hints are only descriptions of what to look for, not commands.
- The system message for the rules of `docs/llm/rules.example.json` is byte for byte `tests/fixtures/llm-system-with-rules.txt`, the one that was tested on the real model (a test compares them).
- If `prompt.txt` has no «Пример 1» or no record in its examples, the bot does not start.

**Teaching**
- After an answer: the user has chosen a stage in a question about an `unknown` record and pressed «Всегда так». The lesson is the quote of the question (§7: in a list only the lines of this person) and the chosen stage. The stage of the rule is the pressed one whatever the LLM says, the offices are "any". The rule is written from the block of a real person, so the code checks it: if `when` has a word of the name of the person of the question (compared as names are in §6: case and Ё/Е do not matter, the patronymic counts), nothing is saved and the bot says so (§7).
- By a message: a text that starts with «Запомни», «Правило» or «Подсказка» (any case, with or without «:»), or the next text after `/rule`. It is a lesson, not a work message. A forwarded message (Telegram marks it with `forward_origin`, older: `forward_date`) is never a lesson: it is always a work message, and `/rule` waits no longer after it.
- One LLM call, the rule writer (`docs/llm/rule-prompt.txt`, `docs/llm/rule-schema.json`, the same models, headers and retries as §4, the lesson is cleaned as in §3), returns: kind `rule` / `hint` / `cannot` / `unclear`, `when`, action, offices, a reason. The prompt lists everything the bot can do; for anything else the answer is `cannot`. `cannot`, `unclear`, a rule without a text or an action, a text over 300 characters → the bot says so and saves nothing. Every end of a lesson goes to the journal (§10), so the owner sees in the report what the user wanted and the bot could not do.
- Preview: the bot reads again the last 15 work messages and tables (as they went to the LLM), with the active rules and with the active rules plus the new one, and compares the actions person by person. Bitrix24 is not called. If the LLM fails, the rule is not offered.
- The draft is shown with «Запомнить» / «Отмена» (§7). Only «Запомнить» makes it active. To correct, the user sends the lesson again in other words.
- `/rules` shows the rules and hints with «Выключить» / «Включить» and «Удалить», then the settings (§5, §6) with «Удалить», then the built-in rules of §5, read-only.
- A setting is not a rule: it is made only by a button under a question, it never goes to the LLM, and it does not count in the limit of 40.

`pnpm eval cases.json rules.json` checks rules on the real model: a case may name the rule expected for a person. Invented examples: `docs/llm/rule-cases.example.json`, `docs/llm/rules.example.json`.

Later, not now: the user answers a question with a text; correcting a plan by a reply to its message.

## 9a. The talk (phase 05)
The user may write to the bot in plain words. **The LLM only says what the user wants; code decides and acts.** The talk never moves a deal, never saves a rule and never changes a plan by itself: every change is shown and confirmed by a button, and goes through the code of §5, §6 and §8. Every check of §6 stays.

**The request.** One LLM call with the models, headers and retries of §4 (`x-data-logging-enabled: false`), the system message `docs/llm/talk-prompt.txt` and the strict schema `docs/llm/talk-schema.json`. The user message is cleaned as in §3 and has, in this order:
- what the bot can do and cannot do: `docs/llm/talk-can.txt` (the list of the rule writer, plus: answer questions about the last plan and the rules, change the last plan);
- the active rules and hints with numbers, the settings, the built-in rules in plain words (as `/rules` shows them);
- the last plan of this user, if the plan of the last work message is younger than 24 hours, with the plans that came from it (after answers and changes): every person with a number, what the bot wants or did («хочу перевести в ОФОРМЛЕН, сейчас ПРИГЛАШЕН, офис АВТОБУС», «переведено в …», «не переведено: …», «без изменений: …», «вопрос: <reason>» with the quote, «был вопрос: … На него уже ответили.»), the notes, the mode line. Else «За последние сутки плана нет.»;
- «Ждут ОС (с прошлых сообщений)» (fix round 05b): the people of the list who are not in that plan, numbered after its people (from 1 when there is no plan), each «ждёт ОС с 19.12: не нашёл сделку» or «ждёт ОС с 19.12: вопрос без ответа: <reason>» with the quote. A change may name them like people of the plan: `leave_out` takes the person out of the list («Петренко больше не жди»), a stage or a name searches again as for a person of «Без изменений»;
- the editable phrases (§7), after the rules: key, default text and the text now («- no_deal: «не нашёл сделку», сейчас «…»»);
- the last 6 texts of the talk (the user's and the bot's) younger than 2 hours;
- the new text.

**The answer**: `kind`, `reply`, `changes` (a person number, a stage: `registered` / `not_registered` / `working` / `not_working` / `leave_out` / `same`, and `name`: how the person is written in CRM as the user wrote it, or ""), `phrase` and `text` (for `wording`, else "").
| kind | code does |
| --- | --- |
| `work` | the text goes to reading (§1, steps 2–6), exactly as a work message; `reply` is not shown |
| `answer` | shows `reply` |
| `change` | checks the numbers, shows «Понял так:» with «Да, так» / «Нет» (§7) |
| `rule` | the text goes to the rule writer: the usual draft and preview of §9 |
| `ask` | shows `reply`; the next typed text continues the talk |
| `wording` | checks the phrase and the text, shows «Понял так:» with «Да, так» / «Нет» (§7); «Да, так» saves a setting `text` (§10) |
| `cannot` | «Пока так не умею, записал на доработку.» (§7), the owner gets it at once as for a lesson (§7) |
- The `reply` of `answer`, `ask` and `cannot` is checked by code (§7). The talk never reads Bitrix24 by itself: a question the plan cannot answer is answered with «Перешлите сообщение про неё, я проверю.»
- The LLM does not answer: the text goes to reading, as before phase 05. If the LLM is still down, the usual text about the LLM (§7).
- A text of the talk that is not `work` is never used for the preview of a rule.

**A change** names only person numbers of the last plan; an unknown number, two different changes for one person or no plan → a question (§7). Nothing changes before «Да, так»; «Нет» changes nothing; a second press does nothing. «Да, так»:
- «не трогать» for an item not moved yet: it leaves its plan, the plan messages are edited. For an item already moved (or not known): nothing changes, the answer says so (§7). For a person of «Без изменений»: nothing. For a person of an open question: the question is closed.
- A stage: an item not moved yet leaves its plan as above; an open question about the person is closed. Then a new search (§6) with the phones, the people and the offices named in the message (the case «прямо написано …» of §5: no office of its own). The result is shown like the result of a question and waits for the button, also in the auto mode. Then the offer «Только сейчас» / «Всегда так» for every person with a quote (§9: the stage is the chosen one, the lesson is the quote).
- **«Look for this person under another name»** (fix round 05b): a change may give a person a `name` («в срм он …», «в битриксе она …», «ищи как …»). The LLM never answers it with `cannot`: the bot changes nothing in CRM, it only searches again. The name must have at least two words of letters. `same` is the stage the plan already had: of the item, of the case of a person of «Без изменений» (§5), of a question about a deal; a person of «Без изменений» without a stage (a case «ничего не делаю») or of «…: что сделать?» has none, so after «Да, так» the stage question is shown again with the new name and the old quote. With a stage the search goes to that stage. After «Да, так» the old item, line or question is closed as for a stage, and the search (§6, with every check) goes with `fio` = the name of the user, the phones and the offices of the message; the name is added to the people of the message. «в CRM: …» is shown as always. «Всегда так» is offered only when the user named the stage himself, with the name of the quote. Nothing is remembered: the next message with the old spelling is searched as written.

`pnpm eval-talk cases.json [rules.json]` runs the cases on the real model and prints, without names: the case, the expected kind, the kind it got, whether the changes are equal, and every `reply` that breaks the rule of §7. Invented examples: `docs/llm/talk-cases.example.json`.

## 10. Storage
SQLite file on a Docker volume: messages, plans, questions, `people_seen`, `rules`, `settings`, `journal`, `moves`, `options`, `talk`, `waiting`.
- Message texts, plans, questions, the talk and `waiting` are deleted after 30 days. `people_seen`, `rules`, `settings`, `moves` and `options` stay. The journal is kept 90 days.
- A plan: its items (§8), its state (`new`, `moving`, `done`), the Telegram id of its message, whether «Вернуть как было» is running or done. Since phase 05 also: the Telegram ids of all its messages, the plan of the message it came from (after an answer or a change; none for the plan of a message), the names of the people of the message, and for every person what the message says (phones, offices named in it, the quote), so that the talk can search again with another stage.
- A question keeps the plan it was shown with and the Telegram id of its message. The confirmation of a change («Понял так:») is kept as a question without a plan.
- `talk`: user, time, who (user / bot), text, kind. Personal data, never in the logs.
- `waiting` (fix round 05b), «Ждут ОС» of a user: one entry per person (the words of the name, §6), the time, the name, the reason (`noDeal`, `question`), the quote, and what is needed to search again (phones, offices named in the message, the people of the message, the stage of the case or the question). Personal data like the plans, 30 days at most, never in the logs.
  - In: every person of a plan (of a message, an answer or a change) with one of the three forms of «не нашёл сделку» (§7, also the old texts); every question shown with a plan that has no answer for 24 hours (once per question: `questions.waited`). A person who is in the list already gets the new time, quote and reason.
  - Out: the person gets any other result in a later plan (an item, «уже …», any other line of «Без изменений»), a question about the person is answered (a button, «Пропустить», or the talk), a change of the talk is confirmed for the person (`leave_out` = «не ждать», a stage or a name: after the search), 14 days after the last time (dropped silently), 30 days after the entry was made. An open question about a person who has a result goes to the list no more.
  - The list is checked (14 days, questions of a day) when a plan of a message is shown, on `/wait` and on every text of the talk.
- `moves`: see §8. `options`: key and value, one for all users; now only `mode` (`button`, `auto`).
- A message also keeps what was sent to the LLM for it (the text, or the table as text): a new rule is tried on the last 15 of them (§9). It is deleted together with the message. Lessons are stored as messages with a mark and are not used for the preview.
- `rules`: number, kind, text, action, offices, state (draft, on, off, deleted), who created it, when. A draft that was cancelled is removed; one that was never answered is removed after 30 days.
- A message keeps whether the user typed it or forwarded it. A problem («Что-то не так») is stored like a lesson, with the same mark.
- `settings`: number (never given to another setting), kind, key, value, state (on, deleted), who, when. Kind `office`: key = the event of §5, value = an office filter. Kind `word`: key = the word in the «Фамилия» field, value = `use` or `skip`; one setting per word, a new answer replaces the old one. Kind `text` (fix round 05b): key = the key of an editable phrase (§7), value = the text of the user; one setting per phrase, a new text replaces the old one. A deleted setting stays in the table.
- `journal`: time, user id, kind, data (JSON). It is for the owner's report (§7). It is personal data like the rest of the database: it never goes to the stdout logs. Kinds:
  - `message`: people, plan items, «без изменений», questions, «не нашёл сделку: такого человека в CRM нет» (`notFound`), table or text, milliseconds;
  - `question`: its number, the reason (numbers of rules replaced by N, no names), the target stage, the rule, the quote, whether it is a «не понял, что с человеком» question;
  - `answer`: the question, the kind (stage, deal, force, card, skip), the label;
  - `offer`: «Только сейчас» / «Всегда так», for which offer (rule, office);
  - `lesson`: from a message, from the talk or from «Всегда так», the text, the outcome (saved, cancelled, cannot, unclear, name, long, limit, failed, unconfirmed), the reason of the rule writer, the rule number. A draft is «unconfirmed» until «Запомнить» or «Отмена» is pressed;
  - `rule`, `setting`: saved, off, on, deleted, offices changed, with the line as the user sees it;
  - `problem`: the text and the counts of the plan; `not_understood`: the text;
  - `talk`: the kind; for `ask` and `cannot` the text of the user; for `change` how many changes, the confirmation and whether it was confirmed (null until «Да, так» or «Нет»); for `wording` the key of the phrase, the confirmation and whether it was confirmed; `replaced: true` when the reply was replaced. An `answer` of a question closed by the talk has the kind `talk` and the label «разговор: …»;
  - `move`: the plan, by button or auto, how many deals were moved and how many were not; `undo`: the plan, how many were returned and how many were not; `mode`: the new mode;
  - `failure`: where (llm, bitrix, telegram, bot) and during what (message, answer, lesson, move, other);
  - `wait` (fix round 05b): `added`, `left` (a result or an answer), `out` («не ждать»), `expired` (14 days), with the reason; no names.
- A quote in the journal goes through the cleaning of §3 (phones, e-mails, dates), then every word of the name of the person of the question is replaced by «…». Texts typed by the user (lessons, problems, not understood, the talk) are stored as typed, cut to 500 characters.
- The `first_name` of a user for the messages to the owner (§7) is kept only in memory, never in the database or the logs.
- `people_seen` gets every name from every message. A one-time import loads the old names from the user's rules file (`private/`).

## 11. Running
- One container, long polling, no open ports, memory limit 256 MB, restart unless stopped. Same server as the re.Lab app, but its own folder, image and compose project. It must not change anything of re.Lab.
- Telegram is blocked from the server. Reach it through the existing SOCKS5 tunnel: `TELEGRAM_PROXY_URL=socks5://egress-prod:1080`, external Docker network `rb-net`. DNS must go through the proxy too. Bitrix24 and Yandex go directly.
- Telegram down → keep trying with growing pauses, do not exit.
- Env: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_PROXY_URL`, `ALLOWED_USER_IDS`, `BITRIX_WEBHOOK_URL`, `YC_API_KEY`, `YC_FOLDER_ID`, `MOVES_ENABLED` (`true` or `false`, default `false`; §8), `OWNER_USER_ID` (optional, a Telegram id; empty: no messages to the owner, §7), `DB_PATH`.
- Logs: JSON lines with ids and counts only. No names, phones, message texts, webhook URL, tokens.

## 12. Open questions
1. Empty status in the report table: with a reserve reason / with only an object. Until answered the bot asks.
2. «Направлен на работу» together with a reserve reason. Until answered the bot asks.
3. Another table, with «Отработано смен» and «Комментарий», is known only from a description. Its rules are added after a real sample.
