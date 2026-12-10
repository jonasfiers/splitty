# Expense from a sentence (admins, 2026-12-10)

An admin types or dictates one sentence on **New expense** ("Bram paid 18,50 for the taxi, split with me"); the home
model reads it and the form on screen is filled in: only the fields the sentence states. A field only an earlier
sentence filled goes back to how it was before the first sentence; what the user typed or changed by hand stays; a
description from a trip item or typed by the user is never replaced. Filled fields are marked "from sentence" and anything it could
not place listed at the top. The user checks and saves as usual: the model never saves anything.

## How it works
- `POST /admin/expense-from-sentence` `{ groupId, sentence, today, currencyIso }` (`today`: the device's date, used
  when within a day of the server's UTC date; `currencyIso`: the form's currency, what an amount without a currency is
  in, if enabled, else the group's; the answer's `prefill.currencyIso` is always the currency of its amounts) (routes/admin.js): admins only, only while `LLM_URL` is
  set (`GET /admin/me` answers `sentenceExpense: true|false`, the app shows the row from that). Sentence 3–300
  characters; the caller must be in the group. 10 calls a minute per admin; one call at a time to the model across
  Splitty (a second one gets 429 "busy", not a queue).
- `api/llmService.js` `chatJson()`: Ollama `/api/chat` at `LLM_URL`, model **`qwen3-ha`**, `keep_alive: -1`, no
  `num_ctx`, JSON schema as `format`, temperature 0, 20 s timeout. The model is shared with Home Assistant's voice
  assistant and Klets: any other name, `num_ctx` or `keep_alive` makes Ollama load a second 19 GB copy, which does not fit.
- `api/sentenceExpense.js`: the prompt (fixed system part first, then the group's member names, leaf categories,
  currencies and the sentence; no ids or emails) and the mapping of the answer: names to members, using only the words
  of the model's name that the sentence itself contains ("Anna Test" from the member list counts as the "Anna" typed; a
  name the sentence doesn't contain at all, e.g. a guessed "him", is not used), then full name, first name, unique
  start; two matches or none = a flag, never a guess; "for everyone" / "all of us" / "iedereen" in the sentence =
  every member, whatever names the model lists; "everyone except Chloé" / "but me" / "behalve mij" = all but
  the names after the word, read from the sentence (one that can't be matched = a flag, split left as everyone); amounts to minor units (a number that is not written in
  the sentence is refused), currency by code/symbol/name (named with Intl: the database holds only codes; a word several currencies
  share ("$", "dollars", "pesos") is only the form's or the group's currency when that is one, else a flag, never
  another dollar; "US$", "NT$", "USD" that one if enabled; a code in capitals or a country's dollar written in the
  sentence wins when the model's currency is missing, unclear or not in the sentence), and only when the sentence itself names it, category by exact leaf name, dates a year back to a month
  ahead (today's date is never marked, it is the form's default); the speaker's own exact full name
  counts as "me" (the model sometimes writes it for "me") when the sentence speaks in the first person, unless another
  member has the same full name, weights (nights) split by largest remainder. Amount splits are not rescaled.
- Errors: 503 model unreachable/5xx, 504 too slow, 429 busy or rate limit, 422 nothing usable. The sheet then says the
  assistant isn't available and the form works as always.
- Log: one line per call, `[sentence] user=<id> ms=<n> outcome=ok|timeout|unavailable|busy|unreadable flags=<n>`. The
  sentence, prompt and answer are never logged or stored.

## Settings (API env file)
- `LLM_URL=https://llm.home.jonasfiers.eu` switches it on; unset = off for everyone.
- `LLM_TIMEOUT_MS` (optional, default 20000); the API tests set it low.
- Needs the API container's firewall to allow 443 out to llm.home and CT115 to let it in (coordinator).

## Tests
- `api/tests/sentenceExpense.test.js` (the mapping, no model) and `api/tests/sentence.test.js` (through the API with a
  fake Ollama, `api/tests/fakeOllama.js`): run by `scripts/test-api.sh`.
- Smoke: the admin variant of `/admin/me` and a canned answer in `web/smoke/server.mjs`; one step in `smoke.mjs`.

## Eval against the real model (manual, not a gate)
`LLM_URL=https://llm.home.jonasfiers.eu node scripts/llm-eval/run.js [case-id ...]` from a machine allowed to reach
llm.home. Runs the ~20 sentences in `scripts/llm-eval/sentences.json` through the real prompt, model and mapping for a
fixed made-up group (Anna/Bram/Chloé Test, two Annas, EUR/USD/JPY/TWD, today = Thursday 2026-12-10) and prints per
field ok/FAIL and the time per sentence. `VERBOSE=1` prints every result. One sentence at a time (the model is shared).
