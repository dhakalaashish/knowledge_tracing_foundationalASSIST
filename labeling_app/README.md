# FoundationalASSIST Practice Labeling

A small, self-contained web app for labeling FoundationalASSIST problems by hand. For each problem the labeler records:
1. the mathematical practices a student needs, in the order they use them. There are seven: the six NAEP practices and **Math Fact** (recalling mathematical knowledge that a problem requires but does not state: definitions, vocabulary and notation, formulas, theorems, and unit equivalences). Every practice has descriptors for three grade bands, and the bands differ by practice (currently the same for all seven: grade 5 and below, 6 to 9, 10 to 12). A card opens, for each practice, the band that covers its problem's grade (the grade of its primary skill); where a practice's bands leave a grade out, the nearest band opens. The definitions, descriptors and rules to break ties are in `practices.txt`: after editing it, run `npm run practices` (writes `public/practices.js`) and `npm run annotator`. A practice can be added more than once, and each step can have a note on what it requires. Each step gets a tag, the practice's letter and its count: R Representing, A Abstracting and Generalizing, J Justifying and Proving, M Mathematical Modeling, C Collaborative Mathematics, P Procedural Fluency, F Math Fact. A problem's order reads like R1 → F1 → R2 → P1;
2. the top practice (where the problem's difficulty lies): one of those steps;
3. for every common wrong answer, the kind of error: **practice error**, **student guessed**, **misunderstood question** or **can't tell**. For a practice error, the labeler marks each step, in order, as **correctly done**, **incorrectly done**, **did not reach** or **can't tell**. For example, R1 → P1 → J1 could be correct / incorrect / incorrect: justifying could have caught the procedural slip.

**Runs on Cloudflare (free) or with Node.** Both use the same code (`src/core.js`). On Cloudflare the labels are kept in the app's own storage there (a Durable Object, created by the first deploy); with Node, in `annotations/<name>_annotations.json`. Either way, "Download my file" gives a labeler's `<name>_annotations.json`.

**Blind labeling.** A labeler only reads and writes their own file: no one sees another labeler's labels or progress. On arrival, "Who is labeling?" is a menu of the labelers' names (names only):
- picking your name continues your work at your first unfinished problem;
- **+ New labeler** asks for a name and starts a new labeling session. A name that is already in the menu is refused, so no one opens someone else's file by accident.

**Deleting a labeler.** On the start page, "Delete a labeler's labels" lets you pick a labeler and type their name to confirm. Their file is erased for good (every label, the time on every problem, and the name in the menu), and every browser throws away its own copy of their labels the next time it opens the start page. A page that still has that labeler open stops saving, so nothing comes back. The name can then start fresh.

After Continue, the intro box is hidden and only the labeling page shows. "switch labeler" in the header brings the menu back.

**Password.** On this PC there is none: the app answers only this PC. On Cloudflare, or when other computers are let in (`HOST=0.0.0.0`), it is behind one shared password, `APP_PASSWORD`, set in `.env` (copy `.env.example`; `.env` is never committed). Signing in lasts 30 days on that browser; changing the password signs everyone out. Ten wrong passwords from one address block it for 15 minutes. The password does not tell labelers apart: anyone who has it can pick any labeler's name, or delete one.

**Timed.** Every problem has its own stopwatch. It runs only while that problem's card is on screen and the browser window is visible and focused. The total and every running stretch are saved, for later analysis.

## The problems

`public/data/problems.json` holds 100 of the 3,368 distinct FoundationalASSIST problems (about 3%).
- **Problem types and primary skills:** both follow the dataset's distribution (64 fill-in, 24 multiple choice, 11 select-all, 1 ordering; each of the 154 skills at its proportional share, rounded, so 63 skills have at least one problem).
- **Wrong answers:** each problem carries every wrong answer that more than 2 different students gave, with or without help: 793 in total, in 90 problems (10 problems have none). They are counted over all students in `Data/Interactions.csv`. Equal numbers count as one answer, as do multiple-choice answers with the same choices. The right answer is left out, also when it was marked wrong because the student had asked for help. Each shows how many students gave it and how many of those had no help. No model labels or diagnoses.
- **Longer questions:** 35 of the problems are later parts of a longer question (the dataset's Problem Set Id and Problem Part). Their card shows the earlier parts the dataset has, for context only, and says which it does not have.
- **Card order:** one fixed random order, the same for every labeler.

It was built by `Code/tools/build_labeling_sample.js` in the research repository. The report is `Results/labeling_sample/sample_report.md`. To rebuild with another size or seed:
```
node Code/tools/build_labeling_sample.js --n 100 --seed 2026 --min-students 3
```

## Send it to an annotator

```
npm run annotator              # makes the folder annotator/dist/Practice Labeling/
npm run annotator -- --zip     # also zips it: annotator/dist/Practice Labeling.zip
```
Copy the folder to each annotator. It holds one web page that the annotator opens with a double-click: nothing to install, no internet, no password. It asks for their name, leads them through the problems, saves in their browser as they go, and at the end has them download `<name>_annotations.json` and email it to Aashish. The file has the same format as the app's, so it can go straight into `annotations/`. The cards are the app's own (`public/labeling.js`); run the command again after changing them or the sample.

## Run it on this PC

You need Node.js 22 or newer.
```
cd labeling_app
node server.js            # or: npm start
```
Then open http://localhost:8790.

**Settings** (in `.env`, or environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `APP_PASSWORD` | (none) | the password, at least 8 characters; required with `HOST` |
| `PORT` | 8790 | port |
| `HOST` | 127.0.0.1 (this PC only) | address to listen on; `0.0.0.0` lets other computers in |
| `ANNOTATIONS_DIR` | ./annotations | where the `<name>_annotations.json` files go |

## Host it on Cloudflare

The first time, in this folder:
```
npm install               # Cloudflare's tool, wrangler
npx wrangler login        # opens the browser: sign in to Cloudflare and allow it
npm run deploy            # uploads the app, and the password in .env
```
The first deploy asks you to choose your workers.dev subdomain (letters, digits, dashes). It then prints the app's address, `https://practice-labeling.<subdomain>.workers.dev`.

- **Update the app or change the password:** edit the files or `.env`, then `npm run deploy` again. Labels are kept. A new password signs everyone out.
- **Back up the labels:** `npm run backup -- https://practice-labeling.<subdomain>.workers.dev` saves every labeler's `<name>_annotations.json` in `backups/<date and time>/`.
- **Move labels from this PC to the hosted app:** `npm run upload -- https://practice-labeling.<subdomain>.workers.dev aashish` sends `annotations/aashish_annotations.json`.
- **Never delete the Worker in Cloudflare's dashboard** while it holds labels you have not backed up: that deletes them.

**Deploying from GitHub instead (optional).** Push this folder to its own private repository; in Cloudflare's dashboard, open the Worker (after the first deploy) > Settings > Builds > Connect, and choose the repository. Every push then deploys it. The Worker's name must stay `practice-labeling`, as in `wrangler.jsonc`. Push with git, not the website's drag-and-drop, which would upload `.env` and `annotations/`.

To host it elsewhere with `node server.js`, the host must keep files (a server, or a service with a persistent disk): set `HOST=0.0.0.0` and `APP_PASSWORD`, and `ANNOTATIONS_DIR` to a folder that survives restarts.

## How saving works

- Everything is saved automatically:
  - about a second after each change;
  - every 15 seconds while a stopwatch runs;
  - when the tab is hidden or closed.
- The header shows "Saved hh:mm:ss", or "Not saved: retrying" if the server cannot be reached.
- A copy is also kept in the browser. If the server was unreachable, the copy is sent again on the next visit.
- Each save sends only the problems that changed. The server merges per problem by the latest change, so two open tabs of the same labeler do not lose work.
- **Deleted labelers:** `DELETE /api/annotations/<file>` erases everything of that labeler. Saves from a page opened before the delete are refused (410), and a browser's copy of a deleted file is never sent again.
- **Labeler list:** `GET /api/labelers` returns the names (and file names) of everyone with a file, for the menu. A new labeler's file is created as soon as they press Continue.
- **Names:** a name becomes a file name of letters, digits, `-` and `_`, in lower case ("Aashish Dhakal" → `aashish_dhakal_annotations.json`). The same name always opens the same file.
- **Download:** "Download my file" in the header downloads the labeler's own file.

## The annotations file

```json
{
  "labeler": "Aashish",
  "file_name": "aashish",
  "schema": 3,
  "created": "2026-12-03T22:01:13.420Z",
  "updated": "2026-12-03T23:15:02.118Z",
  "sample": {"n": 100, "seed": 2026, "problems_file_sha1": "…"},
  "last_card": 12,
  "problems": {
    "151389": {
      "card": 1,
      "steps": [{"id": "s1", "practice": "Representing", "note": "28 = 7 × ?", "tag": "R1"},
                {"id": "s3", "practice": "Procedural Fluency", "note": "", "tag": "P1"},
                {"id": "s2", "practice": "Justifying and Proving", "note": "check 7 × 4", "tag": "J1"}],
      "top_step": "s1",
      "practices_order": ["Representing", "Procedural Fluency", "Justifying and Proving"],
      "sequence": "R1 → P1 → J1",
      "top_practice": "Representing",
      "top_tag": "R1",
      "wrong_answers": {
        "1": {"wrong_answer": "196", "letters": null, "students": 4, "students_without_help": 3, "error_type": "practice",
              "practice_steps": [{"step": "s1", "tag": "R1", "practice": "Representing", "status": "incorrect"},
                                 {"step": "s3", "tag": "P1", "practice": "Procedural Fluency", "status": "correct"},
                                 {"step": "s2", "tag": "J1", "practice": "Justifying and Proving", "status": "not_reached"}]},
        "2": {"wrong_answer": "14", "letters": null, "students": 3, "students_without_help": 1, "error_type": "guess", "practice_steps": []}
      },
      "done": true,
      "seconds": 312.4,
      "sessions": [{"start": "…", "end": "…", "seconds": 201.0}, {"start": "…", "end": "…", "seconds": 111.4}],
      "first_opened": "…",
      "completed_at": "…",
      "updated_at": "…"
    }
  }
}
```

**Fields:**
- **`problems`:** keyed by FoundationalASSIST `problem_id`; `card` is its position in the labeling order.
- **`steps`:** the practices in the order a student uses them; a practice can repeat. `id` stays with a step when it is moved; `tag` is renumbered by position (the second Representing is R2). `note` is the labeler's optional text on what the step requires.
- **`top_step`:** the id of the top practice's step. `practices_order`, `sequence`, `top_practice` and `top_tag` are kept up to date from `steps` and `top_step`, for convenience.
- **`error_type`:** `practice`, `guess` (student guessed), `misunderstood` (misunderstood the question) or `unsure` (can't tell).
- **`practice_steps`:** for a practice error, one entry per step, in order, matched to it by `step` (the step's id). `status` is `correct`, `incorrect`, `not_reached` or `unsure`. It is empty for the other error types. A misremembered math fact is a practice error at its Math Fact step.
- **Schema 2 files** (before practices could repeat) are converted when opened: one step per practice, and an answer labeled "Not applicable" (no longer an option) needs a new kind of error; the old one is kept as `error_type_v2`.
- **`incomplete`:** true when the labeler ticked "Incomplete question": part of the question is missing. It counts as done, and the labeler can still label it: the labels sit beside the flag, as usual.
- **`seconds`:** the total time on the problem while its card was shown and the window was focused. `sessions` are the separate stretches; the last one of a visit ends at its last save.
- **`done`:** true when the question is marked incomplete, or the problem has at least one step, a top step, and, for every common wrong answer, an error type (for a practice error, a status for every step). The page warns, but does not block, when a practice error has no practice marked incorrectly done.
- **`sample.problems_file_sha1`:** identifies the exact problems file the labels refer to.
