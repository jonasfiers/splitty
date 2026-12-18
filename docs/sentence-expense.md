# Expense from a sentence (2026-12-10; everyone since 2026-12-18, inside Ask Splitty)

Reading one sentence ("Bram paid 18,50 for the taxi, split with me") into the expense form. Since 2026-12-17 part of the
chat, `ask-splitty.md` (page, endpoint, limits, errors, log); it was a pop-up on the form before. This page is about
the reading itself. Fields it filled in are marked "from the chat" on the form and anything it could not place is listed
at the top. The user checks and saves: the model never saves anything.

## How it works
- `api/llmService.js` `chatJson()`: Ollama `/api/chat` at `LLM_URL`, model **`qwen3-ha`**, `keep_alive: -1`, no
  `num_ctx`, JSON schema as `format`, temperature 0, 20 s timeout. The model is shared with Home Assistant's voice
  assistant and Klets: any other name, `num_ctx` or `keep_alive` makes Ollama load a second 19 GB copy, which does not fit.
- `api/sentenceExpense.js`: the prompt (fixed system part first, then the group's member names, leaf categories,
  currencies and the sentence; no ids or emails) and the mapping of the answer: names to members, using only the words
  of the model's name that the sentence itself contains ("Anna Test" from the member list counts as the "Anna" typed; a
  name the sentence doesn't contain at all, e.g. a guessed "him", is not used), then full name, first name, unique
  start; two matches or none = a flag, never a guess; "for everyone" / "all of us" / "iedereen" in the sentence =
  every member, whatever names the model lists; "everyone except Chloé" / "but me" / "behalve mij" = all but
  the names after the word, read from the sentence (one that can't be matched = a flag, split left as everyone); amounts to minor units (a number that is not
  in the sentence is refused; said in words counts, as phone dictation writes it: "achttien euro vijftig", `api/numberWords.js`,
  English and Dutch), currency by code/symbol/name (named with Intl: the database holds only codes; a word several currencies
  share ("$", "dollars", "pesos") is only the group's currency when that is one, else a flag, never
  another dollar; "US$", "NT$", "USD" that one if enabled; a code in capitals or a country's dollar written in the
  sentence wins when the model's currency is missing, unclear or not in the sentence), and only when the sentence itself names it, category by exact leaf name, dates a year back to a month
  ahead (today's date is never marked, it is the form's default); the speaker's own exact full name
  counts as "me" (the model sometimes writes it for "me") when the sentence speaks in the first person, unless another
  member has the same full name, weights (nights) split by largest remainder. Amount splits are not rescaled.

## Settings (API env file)
- `LLM_URL=https://llm.example.org` switches it on; unset = off for everyone.
- `LLM_TIMEOUT_MS` (optional, default 20000); the API tests set it low.
- Needs the API container's firewall to allow 443 out to that host, and that host to let it in.

## Tests
- `api/tests/sentenceExpense.test.js` (the mapping, no model) and `api/tests/sentence.test.js` (through the chat, with a fake
  Ollama, `api/tests/fakeOllama.js`): run by `scripts/test-api.sh`. Smoke: part of the Ask Splitty step.

## Eval against the real model (manual, not a gate)
`LLM_URL=https://llm.example.org node scripts/llm-eval/run.js [case-id ...]` from a machine allowed to reach
that host. Runs the ~35 sentences in `scripts/llm-eval/sentences.json` through the real prompt, model and mapping for a
fixed made-up group (Anna/Bram/Chloé Test, two Annas, EUR/USD/JPY/TWD, today = Thursday 2026-12-10) and prints per
field ok/FAIL and the time per sentence. `VERBOSE=1` prints every result. One sentence at a time (the model is shared).
