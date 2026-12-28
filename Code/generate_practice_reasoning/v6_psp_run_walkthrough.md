# What happens when you run `bash run_qwen4_v6_a100.sh P > qwen4_v6_psp.log`

This document follows step P from start to finish: prompt 1 only (the problem-solving process, PSP) on the labeling app's 100 problems. Each step links to the code that does it. The line numbers are for the files as they are now, before you commit.

**Status:** none of the Python here has run yet; Windows has no Python. The dry run in section 9 is the first time it executes.

**Running it:** typed as written, the command runs in the foreground and stops if the ssh connection drops. To keep it running after you log out, start it with `nohup … &`:

```bash
nohup bash run_qwen4_v6_a100.sh P > qwen4_v6_psp.log 2>&1 &
```

## Contents

- [The whole run at a glance](#the-whole-run-at-a-glance)
- [1. The shell script](#1-the-shell-script-run_qwen4_v6_a100sh)
- [2. label_v6.py starts](#2-label_v6py-starts)
- [3. Where the prompt text comes from](#3-where-the-prompt-text-comes-from)
- [4. Sending the prompts](#4-sending-the-prompts)
- [5. The checks on every answer](#5-the-checks-on-every-answer)
- [6. Retries and when a problem counts as done](#6-retries-and-when-a-problem-counts-as-done)
- [7. What the run writes](#7-what-the-run-writes)
- [8. Safety checks](#8-safety-checks-that-stop-the-run-instead-of-writing-wrong-data)
- [9. Commands, in order](#9-commands-in-order)

## The whole run at a glance

| # | What happens | Where |
|---|---|---|
| 1 | The shell script checks its inputs, waits for a free GPU and starts the vLLM server with Qwen4-35B | [run_qwen4_v6_a100.sh](run_qwen4_v6_a100.sh) |
| 2 | It runs `label_v6.py --rows sample --until 1 --column-prefix qwen4_35b_v6_psp` | [run_qwen4_v6_a100.sh#L93-L104](run_qwen4_v6_a100.sh#L93) |
| 3 | `label_v6.py` builds the 100 problems from the app's card list, Problems.csv, the rendered problem texts and Skills.csv | [label_v6.py#L170](label_v6.py#L170) |
| 4 | It builds one system prompt and one user prompt per problem | [prompts.py#L1371](prompts.py#L1371), [prompts.py#L1155](prompts.py#L1155) |
| 5 | It sends up to 128 at a time to the server | [label_v5.py#L314](label_v5.py#L314), [providers.py#L130](providers.py#L130) |
| 6 | Each answer must pass: a complete reply (not cut off, not empty) → one JSON object → keys 1, 2, 3… → non-empty steps | [section 5](#5-the-checks-on-every-answer) |
| 7 | A failed answer is asked again, in a fresh conversation, up to 4 attempts per problem | [label_v5.py#L280](label_v5.py#L280) |
| 8 | Each problem's record is saved after every round, so a stopped run resumes where it was | [label_v6.py#L509](label_v6.py#L509) |
| 9 | A second pass (`--retry-failed`) gives problems that failed all 4 attempts 4 more | [run_qwen4_v6_a100.sh#L99](run_qwen4_v6_a100.sh#L99) |
| 10 | The processes go into the `Data/Problems.csv` column `qwen4_35b_v6_psp_psp`, and a summary is printed | [label_v6.py#L641](label_v6.py#L641), [run_qwen4_v6_a100.sh#L107](run_qwen4_v6_a100.sh#L107) |

---

## 1. The shell script ([run_qwen4_v6_a100.sh](run_qwen4_v6_a100.sh))

**Before the server starts:**

| Lines | What it does |
|---|---|
| [L23-L25](run_qwen4_v6_a100.sh#L23) | `set -u` (an unset variable is an error), moves into `Code/generate_practice_reasoning`, and reads the steps you gave (`P`). |
| [L26-L33](run_qwen4_v6_a100.sh#L26) | With no step, it prints the usage and stops. A run never starts by accident. |
| [L35-L36](run_qwen4_v6_a100.sh#L35) | Sets `PROBLEMS_JSONL=problems_rendered_context.jsonl`: the problem texts. The 293 fixable incomplete problems have the earlier part of their set in front. Python output is unbuffered, so the log fills as it goes. |
| [L37-L46](run_qwen4_v6_a100.sh#L37) | Settings you can override, e.g. `WORKERS=64 bash …`. The defaults are: venv `~/vllm-qwen4`, model `Qwen/Qwen4-35B-A3B-FP8`, port 8012, 128 workers, `MAX_TOKENS` 32768, effort high. |
| [L47-L49](run_qwen4_v6_a100.sh#L47) | Stops if vLLM, the rendered problem file or `labeling_app/practices.txt` is missing. |
| [L50-L51](run_qwen4_v6_a100.sh#L50) | Stops on an unknown step. `WRONG=app` works only with step S alone. |
| [L54-L57](run_qwen4_v6_a100.sh#L54) | `COMMON`: the arguments every call of `label_v6.py` gets. See the list below. |
| [L58-L70](run_qwen4_v6_a100.sh#L58) | The prefix (`qwen4_35b_v6`) and the log name (`logs/qwen4_v6_`). With `SMOKE=1` they become `smoke_qwen4_35b_v6` and the run uses a copy of Problems.csv, so the real file isn't touched. |

`COMMON` passes:
- the OpenAI-compatible server at `http://localhost:8012/v1`;
- the model, the worker count, the token limit and temperature 1.0;
- an extra request body with `reasoning_effort: high`, `top_k 20`, `top_p 0.95` and `min_p 0`.

These are the model card's sampling settings for thinking mode.

**The server:**

| Lines | What it does |
|---|---|
| [L73-L76](run_qwen4_v6_a100.sh#L73) | Waits, checking every 2 minutes, until the GPU is free: no other KT or label script running, and under 4 GB of GPU memory in use. |
| [L79-L82](run_qwen4_v6_a100.sh#L79) | Starts the vLLM server in the background. Its log is `logs/qwen4_server.log`. Its options: the qwen4 reasoning parser (thinking is split off from the answer), prefix caching (the shared system prompt is computed once), up to 128 conversations at once, and 131,072-token context. |
| [L83](run_qwen4_v6_a100.sh#L83) | `trap … EXIT`: the server is stopped when the script ends, however it ends. |
| [L84-L91](run_qwen4_v6_a100.sh#L84) | Polls `/v1/models` every 10 s, for up to 60 minutes, until the server answers. If the server process dies first, it prints the end of the server log and stops. |

**Running step P** ([L93-L104](run_qwen4_v6_a100.sh#L93)):
- [L95](run_qwen4_v6_a100.sh#L95): for step P (no SMOKE), the rows are `sample`.
- [L96](run_qwen4_v6_a100.sh#L96): P sets the prefix to `qwen4_35b_v6_psp` and adds `--until 1`.
- [L99](run_qwen4_v6_a100.sh#L99) runs `label_v6.py` twice, both into `logs/qwen4_v6_P.log`:
  1. `--rows sample`: the normal run;
  2. `--rows sample --retry-failed`: problems that failed all their attempts get a fresh set of attempts (section 6).
- [L100-L103](run_qwen4_v6_a100.sh#L100): if either call exits with an error, it prints the end of the step log and stops.

**The summary** ([L106-L133](run_qwen4_v6_a100.sh#L106)) reads every `runs/qwen4_35b_v6_psp/rows/*.json` and prints:
- how many problems are ok or failed;
- for each prompt that ran (only prompt 1 here), its statuses;
- the number of calls, the average tokens written per call, and how many answers were cut off at the token limit.

**What goes where:**
- **`qwen4_v6_psp.log`** (your redirect) gets only the `===` lines: waiting, server ready, step started or finished, and the summary.
- **`logs/qwen4_v6_P.log`** has the details: one line per problem, PROGRESS lines and the outputs written.

---

## 2. label_v6.py starts

**`main()`** ([label_v6.py#L684](label_v6.py#L684)), in order:

1. **Arguments** ([parse_args, L76](label_v6.py#L76)).
   - `--until 1` ([L94](label_v6.py#L94)) means only prompt 1 is sent.
   - The prefix and run folder are set at [L115-L116](label_v6.py#L115): `runs/qwen4_35b_v6_psp/`.
   - The provider options (`--base-url`, `--extra-body` …) come from [generate.add_provider_args, generate.py#L70](generate.py#L70).
2. **Importing the prompt text** (`import prompts`).
   - Python runs the check at [prompts.py#L1420](prompts.py#L1420): the one-shot example written inside the PSP system prompt must parse as JSON and match `_EX_PSP` ([prompts.py#L1253](prompts.py#L1253)). That's the copy the examples of prompts 2–5 use.
   - If the two differ, or the example isn't valid JSON, the script stops here before anything is sent.
3. **The `Prompts` object** ([L122-L144](label_v6.py#L122)).
   - It reads `labeling_app/practices.txt` ([practices_text.load, practices_text.py#L17](practices_text.py#L17)). This happens even for P, although prompt 1 doesn't use the practices.
   - It builds system prompt 1 once ([L129](label_v6.py#L129)).
4. **The 100 problems** ([load_items, L170](label_v6.py#L170)); see below.
5. **Dry run** ([L695](label_v6.py#L695), [dry_run, L650](label_v6.py#L650)). With `--dry-run` it prints system prompt 1 and the first four user prompts, then stops. Nothing is sent.
6. **The provider** ([L699](label_v6.py#L699)): `OpenAIProvider` ([providers.py#L110](providers.py#L110)), an OpenAI client pointed at the local vLLM server.
   - API-level retries: 8 (`--max-retries`).
   - Timeout: 3,600 s per call, because a server under full load can be slow.
7. **The manifest lock** ([run_config, L305](label_v6.py#L305) and [check_manifest, L347](label_v6.py#L347)); see section 8.
8. **The call log** ([generate.log_invocation, generate.py#L206](generate.py#L206)): one line appended to `runs/qwen4_35b_v6_psp/invocations.jsonl`, with the command line and the settings.
9. **Calling the model** ([run, L512](label_v6.py#L512)); see sections 4–6.
10. **Writing the outputs** ([write_outputs, L582](label_v6.py#L582)); see section 7.

**How the 100 problems are found** ([load_items, L170](label_v6.py#L170)):

| Step | What it does | Where |
|---|---|---|
| Problem texts | Reads all of `problems_rendered_context.jsonl`: row → `{row, problem_id, text}` | [common.load_problems, common.py#L155](common.py#L155); the file name is set at [common.py#L23](common.py#L23) |
| Problems.csv | Reads `Data/Problems.csv` with Python's csv module | [L174-L177](label_v6.py#L174) |
| `--rows sample` | Reads the card list `labeling_app/public/data/problems.json`, in card order. Card 6 is now problem 52069. | [L180-L181](label_v6.py#L180), [sample_rows, L149](label_v6.py#L149) |
| Card → row | Each card's problem id is looked up in Problems.csv. When an id is on more than one row (a problem set), the row with the card's `Problem Part` is used. | [L157-L164](label_v6.py#L157) |
| Text matches row | The problem id in the rendered text file must equal the one in Problems.csv for that row | [L189-L190](label_v6.py#L189) |
| Correct answer | Multiple-choice answers joined by "; ", fill-in answers joined by " or ". Ordering items have none in the data and say so. | [common.correct_answer, common.py#L86](common.py#L86) |
| Skills | All the problem's skill codes and names from `Data/Skills.csv`, each once, in file order | [common.load_skills, common.py#L101](common.py#L101) |
| Grade | From the first skill code: `7.RP.A.3` → 7, `HS…` → 12, `K…` → 0 | [practices_text.grade_of, practices_text.py#L59](practices_text.py#L59) |
| Wrong answers | Loaded from `common_wrong_answers.csv` (2+ students) and stored in the record, but prompt 1 never uses them | [L205-L215](label_v6.py#L205) |

---

## 3. Where the prompt text comes from

Each call is one conversation with two messages: a system prompt and a user prompt.

**System prompt 1** is the same for every problem. It's your text, word for word, apart from the fixes listed below.
- **Text:** [prompts.V6_SYSTEM1, prompts.py#L1371](prompts.py#L1371).
- **Chosen by:** [prompts.v6_system, prompts.py#L1217](prompts.py#L1217), which returns `V6_SYSTEM1` when `n == 1`.
- **Built:** once, at [label_v6.py#L129](label_v6.py#L129).
- **Called from:** [ready_requests, label_v6.py#L432](label_v6.py#L432), through `P.system(1, grade)` ([L133](label_v6.py#L133)). The grade doesn't change prompt 1.

**Fixes to your text:**
- the commas missing after steps 6, 7 and 8 of the example output;
- "the a careful student" → "a careful student";
- "must at" → "must be at", from the earlier version.

**User prompt 1** is one per problem. The template is [prompts.V6_TEMPLATES[1], prompts.py#L1155](prompts.py#L1155):

```
Problem ({ABOUT}):

{PROBLEM}

Correct answer: {CORRECT}

Write the problem-solving process: every step a student must take to get from reading this item to the correct answer, in order.
```

**Filling the template** ([label_v6.fill, L277](label_v6.py#L277), which calls [common.fill, common.py#L68](common.py#L68)):
- `common.fill` replaces only the names in [PLACEHOLDER_RE, common.py#L65](common.py#L65), in a single pass. Braces that happen to appear in a problem's text are left alone.
- `{ABOUT}` comes from [about_text, L230](label_v6.py#L230): `Grade 7, Associated Concepts: "<skill name>", "<skill name>"`.
  - A high-school skill gives `High School`; a K skill gives `Kindergarten`.
  - A problem with no skill code gets no grade and `Associated Concepts: none given`.
  - The skill names are exactly as they are in Skills.csv, including its typo "FIgures".
- `{PROBLEM}` is the rendered text from section 2.
- `{CORRECT}` is the correct answer from section 2.

**To see the exact text the model gets:**
- **Before running, on Windows:** [v6_prompt_preview.md](v6_prompt_preview.md), made by `node tools/preview_v6_prompts.js`.
- **On the A100:** the dry run (section 9).
- **After the run:** every record stores its user prompt, and the manifest stores the system prompt (section 7).

---

## 4. Sending the prompts

**The main loop** ([run, L512](label_v6.py#L512)):

| Lines | What it does |
|---|---|
| [L515-L529](label_v6.py#L515) | For each of the 100 rows, it loads `runs/…/rows/row_NNNNN.json` if it exists ([common.load_row, common.py#L784](common.py#L784)). A row that is already ok or failed is skipped, so restarting the script resumes where it stopped. A new row gets a fresh record ([new_record, L377](label_v6.py#L377)): the problem, its skills and grade, and empty parts p1–p5. |
| [L537-L538](label_v6.py#L537) | Rows go in chunks of 4 × workers = 512. The 100 problems are one chunk. |

**Each chunk** is processed in rounds ([run_chunk, L481](label_v6.py#L481)):
1. **Pick the prompts that can go now** ([ready_requests, L425](label_v6.py#L425)).
   - A row whose prompt 1 is pending (or waiting for a retry) gets one request ([L432](label_v6.py#L432)). Its key is `r01219_p1`, and it carries the system prompt, the user prompt and the step id 11 ([STEP, L72](label_v6.py#L72)).
   - With `--until 1`, nothing after prompt 1 is ever queued ([L434](label_v6.py#L434)).
2. **Send them all** ([call_batch, label_v5.py#L314](label_v5.py#L314)): a pool of 128 threads, one HTTP request each. The vLLM server batches them on the GPU.
3. **Each request** ([OpenAIProvider.call, providers.py#L130](providers.py#L130)):
   - **Sends** `model`, the two messages, `max_completion_tokens` 32768, temperature 1.0, and the extra body (effort high, top_k, top_p, min_p).
   - **Splits off the reasoning:** the thinking text, which the server's reasoning parser returns, is stored apart from the answer ([split_think, providers.py#L30](providers.py#L30)).
   - **Logs** the request, the answer, the reasoning, the token usage, the finish reason and the served model name. The logged request names the system prompt by its name and sha256 ([system_ref, providers.py#L42](providers.py#L42)) instead of copying its 3,000 characters into every record.
4. **Check each answer** ([L499-L507](label_v6.py#L499); section 5) and record the attempt.
5. **Save every row file** after the round ([L509](label_v6.py#L509)). Files are written atomically ([common.write_json_atomic, common.py#L792](common.py#L792)), so a crash can't leave a half-written row.
6. **Repeat** until no prompt is pending. Only answers that failed are sent again.

**Progress:** after the chunk, the script prints one line per problem, such as `row 1219: ok process of 6 steps (prompts 1-1)` ([L540-L556](label_v6.py#L540)). It also prints PROGRESS lines with the time left ([common.Progress, common.py#L982](common.py#L982)).

---

## 5. The checks on every answer

An answer passes only if it gets through all four layers, in this order. A failure anywhere counts as one failed attempt of that problem, and its reason is stored.

| # | Check | What fails it | Where |
|---|---|---|---|
| 1 | **The HTTP call succeeds** | The server can't be reached or returns an error. The OpenAI client retries this itself, up to 8 times with back-off, before the attempt counts as failed. | [providers.py#L113-L120](providers.py#L113) |
| 2 | **The reply is complete** | The answer was cut off at the 32,768-token limit (`finish_reason == "length"`), or it's empty after the thinking is removed | [providers.py#L157-L160](providers.py#L157) |
| 3 | **It's exactly one JSON object** | Anything other than a single JSON object, or one object inside a single ```json fence. Text before or after it, two objects, or a list fail. Two repairs are allowed, and each is kept only if the result then parses: backslashes that aren't JSON escapes (LaTeX), and a comma before a closing `]` or `}`. The repair used is recorded as `json_extraction`. | [common.parse_json_answer, common.py#L199](common.py#L199); [FENCE_RE and TRAILING_COMMA_RE, common.py#L188](common.py#L188) |
| 4 | **It follows the PSP format** | The object is empty; the keys aren't 1, 2, 3… in order (no gaps, no `"Step 1"`, no `"steps": [...]`); or a step is empty or not text. Numbers given as values are turned into text, and runs of spaces are collapsed. | [common.check_v6_psp, common.py#L632](common.py#L632); [_step_number, common.py#L606](common.py#L606) |

The checked answer is stored as `{"steps": [{"step": 1, "text": "..."}, ...]}`. Prompts 2–5 later get it as numbered lines ([psp_text, label_v6.py#L244](label_v6.py#L244)).

**What the checks do *not* verify** for prompt 1. These answers pass:

| Not checked | Why it matters | Possible check (not built) |
|---|---|---|
| **That the process reaches the correct answer** | Your format has no final-answer field, so the code can't compare it with the correct answer. A process with a math mistake or a different answer passes. | Fail the answer unless the correct answer appears in the last steps (for numbers, after normalizing 14.4 / 14.40). Or add a `"final_answer"` key. |
| **That the math in each step is right** | There's no arithmetic check. | Only by reading, for example in the review file (section 9), or a second model as a checker. |
| **That the steps are at the grade level, and how many steps there are** | One step or 40 steps both pass. | A warning when the count is outside a range, e.g. under 3 or over 25. |
| **Duplicate keys** | `{"1": "a", "2": "b", "1": "c"}` is read by Python as `{"1": "c", "2": "b"}` and passes with step 1 replaced. | Parse with `object_pairs_hook` and reject repeated keys. |
| **That the steps cover only the current part** of a multi-part problem | It's asked for in the prompt but not checked. | By reading. |

Tell me which of these you want, and I'll add them. A failed check is simply asked again, so a strict check costs some extra calls.

---

## 6. Retries and when a problem counts as done

**Recording an attempt** ([add_attempt, label_v5.py#L280](label_v5.py#L280)):
- An attempt that passes sets the part to `ok`, storing the answer, the parsed JSON and the checked steps.
- A failed attempt sets the part to `pending_retry`, which sends it again in the next round as a fresh conversation, with no memory of the earlier attempt.
- After 1 + `--max-retries-per-problem` = **4 failed attempts**, the part is `failed`. Every attempt, with its reason, stays in the record.

**The row's status** ([settle, label_v6.py#L403](label_v6.py#L403)). With `--until 1`, only prompt 1 counts:
- the row is `ok` once its prompt 1 is ok;
- `failed` once prompt 1 has failed all 4 attempts;
- otherwise `pending`.

Wrong answers and prompts 2–5 are ignored ([L404-L415](label_v6.py#L404)).

**The second pass** (`--retry-failed`):
- Only failed parts are reopened ([label_v6.py#L521-L523](label_v6.py#L521), [reopen, label_v5.py#L273](label_v5.py#L273)). Their old attempts are moved to `earlier_failed_attempts`, and they get 4 new ones.
- Rows that are ok aren't sent again.
- In all, a problem can have up to 8 attempts before it stays failed.

**Going on to prompts 2–5 later:** run the same prefix with a higher `--until`. Rows that are ok at `--until 1` become pending again and continue from prompt 2, and prompt 1 is not redone.

---

## 7. What the run writes

**Files in `runs/qwen4_35b_v6_psp/`:**

| File | Contents | Written by |
|---|---|---|
| `rows/row_01219.json` … (100 files) | One record per problem: row, problem id, text, type, correct answer, skills, grade, and `p1` with every attempt. Each attempt holds the user prompt, the system prompt's name and sha256, the request settings, the answer, the reasoning, token usage, finish reason, failure kind and reason, and the parsed JSON. `p1.final` holds the status, the answer, `answer_json` and `checked`. Parts p2–p5 stay `pending`. | [L509](label_v6.py#L509), [L544](label_v6.py#L544) |
| `manifest.json` | Settings that must not change within the run folder (section 8). It also holds the full text of system prompt 1 and the user template. It has the sha256 of the problem, skill and wrong-answer files, the environment (package versions, GPU) and the creation time. | [check_manifest, L347](label_v6.py#L347) |
| `invocations.jsonl` | One line per call of `label_v6.py` (here 2): the command line and the settings | [generate.py#L206](generate.py#L206) |
| `failed_problems.csv` | The problems whose prompt 1 failed every attempt, with the last reason. Empty when all 100 pass. | [L585-L593](label_v6.py#L585) |
| `failed_items.csv` | The wrong answers whose prompt 4 or 5 failed. Always empty for P, because those prompts don't run. | [L594-L607](label_v6.py#L594) |

**The CSV columns:**
- `Data/Problems.csv` gets the seven columns `qwen4_35b_v6_psp_*` ([csv_values, L565](label_v6.py#L565); [common.write_columns, common.py#L939](common.py#L939)). Only `qwen4_35b_v6_psp_psp` is filled, with the JSON `{"steps": [...]}`, and only on the 100 rows. The other six stay empty because prompts 2–3 didn't run.
- `write_columns` checks each row's problem id before writing.
- It saves a backup at `runs/_csv_backups/Problems.before_qwen4_35b_v6_psp.csv`. The second pass overwrites that backup with the file as the first pass left it. The real "before" copy is the one in git.
- `Data/wrong_answer_diagnosis_qwen4_35b_v6_psp.csv` is not written, because prompt 5 doesn't run ([L609](label_v6.py#L609)).

**The logs:**
- `logs/qwen4_v6_P.log`: both passes in full.
- `logs/qwen4_server.log`: the server's own log.
- `qwen4_v6_psp.log`: the `===` lines and the summary.

---

## 8. Safety checks that stop the run instead of writing wrong data

**Card list → rows:**
- A card that matches no Problems.csv row, or more than one, stops the run with the card number ([L161-L162](label_v6.py#L161)).
- So does a duplicated row in the card list ([L165-L166](label_v6.py#L165)).

**Problem ids must agree across files:**
- the rendered text file and Problems.csv ([L189-L190](label_v6.py#L189));
- the wrong-answer file and Problems.csv ([L211-L212](label_v6.py#L211));
- the run log and Problems.csv, when the columns are written ([common.py#L939](common.py#L939)).

**The worked example:** the example in prompt 1 must match the one prompts 2–5 use ([prompts.py#L1420](prompts.py#L1420)).

**The manifest lock** ([run_config, L305](label_v6.py#L305); [check_manifest, L347](label_v6.py#L347)):
- **First run in a folder:** it writes the settings to `manifest.json`.
- **Later runs:** they're refused if any of these differ:
  - provider, model or generation settings (`params`: token limit, temperature, extra body);
  - `min_students`, or which wrong-answer list is used;
  - **the text of any prompt the run sends.** Each prompt is hashed on its own, system and user template together (`prompt_sha256`).
  - `practices.txt`, only when prompt 2 or later runs (`practices_sha256` is empty for P, and an empty value doesn't count as a difference).
- **What a refusal looks like:** the run stops with `Settings differ from runs/…/manifest.json in: the text of prompt 1`, so one folder never mixes answers from two prompt versions. Use a new `--column-prefix` for a new version, or `--force` to continue anyway; with `--force`, the change is recorded under `config_changes`.

**I changed the manifest lock today:**
- **Before:** the manifest locked the text of all five prompts even when only prompt 1 ran. Editing prompt 2 would have blocked a rerun of step P.
- **Now:** only the prompts the run sends are locked. A later run with a higher `--until` adds its prompts to the manifest.

**The token limit:** an answer cut off at the limit is never accepted as a short answer. It's a failed attempt and is asked again (check 2 in section 5).

---

## 9. Commands, in order

1. **On Windows:** commit and push the files listed in the chat message, including `labeling_app/public/data/problems.json`, which has the new card 6.
2. **On the A100,** from `~/knowledge_tracing_foundationalASSIST`:

   ```bash
   git pull --no-rebase
   cd Code/generate_practice_reasoning
   PROBLEMS_JSONL=problems_rendered_context.jsonl python3 label_v6.py --provider openai --model x --rows sample --until 1 --dry-run
   ```

   The dry run imports everything, which runs the example check at [prompts.py#L1420](prompts.py#L1420). It loads the 100 cards and prints system prompt 1 and four user prompts, without starting the server or sending anything. Check the `Problem (Grade …, Associated Concepts: …)` line, and that a later part shows its earlier part first.
3. **Start the run:**

   ```bash
   nohup bash run_qwen4_v6_a100.sh P > qwen4_v6_psp.log 2>&1 &
   ```

   - **Time:** about 10–15 minutes to load the server, then a few minutes for the 100 calls.
   - **Overall status:** `grep "^===" qwen4_v6_psp.log`
   - **Live progress:** `tail -f logs/qwen4_v6_P.log`
4. **When it's done, push from the A100:**

   ```bash
   git add Data/Problems.csv runs/qwen4_35b_v6_psp
   git commit -m "v6 PSP for the 100 labeling problems (qwen4_35b_v6_psp)"
   git push
   ```

5. **On Windows:** `git pull --no-rebase`, then

   ```powershell
   node Code/generate_practice_reasoning/tools/v6_psp_review.js
   ```

   It writes `Results/labeling_sample/psp_qwen4_35b_v6_psp.md`: each card's problem, correct answer and steps, in card order ([tools/v6_psp_review.js](tools/v6_psp_review.js)).
