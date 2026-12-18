# Ask Splitty (2026-12-17; every signed-in user since 2026-12-18)

A chat page (`/ask`, linked from Home, Admin and a blank new expense; `/admin/ask` redirects there) that answers questions about the user's own
balances, spending and expenses, and drafts an expense typed as a sentence, in English or Dutch. Trips are left out.
Deliberately controlled (Jonas, 2026-12-17, after weighing a freer version where the model writes the answers).

## How it works
- **The model only says which lookup is asked** (`balance`, `spending`, `find`, or `add` / `other`), in the question's own
  names and words. Splitty matches the names, works out the dates, looks it up and words the answer. No amount, expense
  description, id or email goes to the model, so it can't get an amount wrong or be steered by a description.
  Group, people and category names do go in.
- `POST /ask` (`api/routes/ask.js`) `{ question, today, previous? }` or `{ previous, pick: { field, id } }` (an option of a "which one?": no
  model call, except for an expense's group). Every signed-in user (admins only until 2026-12-18), only while `LLM_URL` is set (`GET /admin/me` → `askSplitty`, for
  everyone). 15 questions a minute per user; one model call at a time across Splitty. Errors: 503 model unreachable, 504 too slow, 429 busy or limit, 422 no usable answer.
- `api/expenseChat.js` (pure): prompt, schema, mapping. Every field is **required and nullable**, and named `a_kind`,
  `b_group`, …: Ollama writes fields alphabetically, and optional ones got skipped (46% → 98% right on the eval set).
  Months and "last 30 days" are read from the question in code, as are weekdays. An unclear name is asked about, never picked.
- **An expense** ("Bram paid 18,50 for the taxi, split with me"): the group is the one named, else the one the chat was
  opened from (`groupId`), else the only one that has everybody named, else asked. A second model call then reads the
  sentence (`sentence-expense.md`). The chat shows the draft; "Check and save" opens the normal form filled in, and only
  saving there adds it. Then back to the chat, where the draft links to the expense instead (so it isn't added twice).
- `api/expenseLookups.js`: `balance`, `spending`, `find`. Each takes the user's id and only reads that user's groups, so they
  can later be tools for a model or an MCP server. Currencies are never added up or compared. Balances use
  `api/settlePlan.js`, a copy of the web app's (a web test compares them).
- While it works, the logo cat (`CatAvatar` state `thinking`) glances around; when the model or Splitty can't be reached (503 or
  no answer) it naps (`napping`): "Splitty’s cat is napping. Try again later." (Jonas, 2026-12-18; the only cat moment).
- `web/src/utils/askAnswer.js` words the answer, and always shows what was looked up, so a misread question is visible.
- A follow-up sends the last query back as `previous`; the server keeps nothing. The conversation lives in the app's memory.
- Log: `[ask] user=<id> ms=<n> outcome=…`. Never the question or the answer.

## Tests and eval
- `api/tests/expenseChat.test.js`, `ask.test.js`, `sentence.test.js` (expenses), `web/src/utils/askAnswer.test.js`, and a smoke section.
- Real model, manual: `LLM_URL=… node scripts/llm-eval/run-chat.js [--fresh | --fresh2 | --add]`. 2026-12-17: 98% on the tuned set. On
  first run, the held-out sets gave 87% (then code fixes) and 92%. After a prompt change, write new held-out questions.
