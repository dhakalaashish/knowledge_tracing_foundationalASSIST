# FoundationalASSIST Practice Labeling

A small, self-contained web app for labeling FoundationalASSIST problems by hand. For each problem the labeler records:
1. the mathematical practices a student needs, in the order they use them;
2. the top practice (where the problem's difficulty lies);
3. for every common wrong answer, the kind of error: **practice error**, **guess**, **not applicable** or **can't tell**. For a practice error, the labeler marks each of the problem's practices, in the problem's order, as **correctly done**, **incorrectly done**, **did not reach** or **can't tell**. For example, Representing → Procedural Fluency → Justifying and Proving could be correct / incorrect / incorrect: justifying could have caught the procedural slip.

**No database and no packages.** One Node file serves the page and saves each labeler's work to `annotations/<name>_annotations.json`.

**Blind labeling.** A labeler only reads and writes their own file: no one sees another labeler's labels or progress. On arrival, "Who is labeling?" is a menu of the labelers' names (names only):
- picking your name continues your work at your first unfinished problem;
- **+ New labeler** asks for a name and starts a new labeling session. A name that is already in the menu is refused, so no one opens someone else's file by accident.

**Deleting a labeler.** On the start page, "Delete a labeler's labels" lets you pick a labeler and type their name to confirm. Their file is erased for good (every label, the time on every problem, and the name in the menu), and every browser throws away its own copy of their labels the next time it opens the start page. A page that still has that labeler open stops saving, so nothing comes back. The name can then start fresh.

After Continue, the intro box is hidden and only the labeling page shows. "switch labeler" in the header brings the menu back.

**Timed.** Every problem has its own stopwatch. It runs only while that problem's card is on screen and the browser window is visible and focused. The total and every running stretch are saved, for later analysis.

## The problems

`data/problems.json` holds 100 of the 3,368 distinct FoundationalASSIST problems (about 3%).
- **Problem types and primary skills:** both follow the dataset's distribution (64 fill-in, 24 multiple choice, 11 select-all, 1 ordering; each of the 154 skills at its proportional share, rounded, so 63 skills have at least one problem).
- **Wrong answers:** each problem carries every wrong answer that more than 2 different students gave, with or without help: 793 in total, in 90 problems (10 problems have none). They are counted over all students in `Data/Interactions.csv`. Equal numbers count as one answer, as do multiple-choice answers with the same choices. The right answer is left out, also when it was marked wrong because the student had asked for help. Each shows how many students gave it and how many of those had no help. No model labels or diagnoses.
- **Card order:** one fixed random order, the same for every labeler.

It was built by `Code/tools/build_labeling_sample.js` in the research repository. The report is `Results/labeling_sample/sample_report.md`. To rebuild with another size or seed:
```
node Code/tools/build_labeling_sample.js --n 100 --seed 2026 --min-students 3
```

## Run it

You need Node.js 18 or newer.
```
cd labeling_app
node server.js            # or: npm start
```
Then open http://localhost:8790.

**Settings** (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8790 | port |
| `HOST` | 0.0.0.0 | address to listen on |
| `ANNOTATIONS_DIR` | ./annotations | where the `<name>_annotations.json` files go |

## Host it

Upload this folder to any machine or service that runs Node:
- a VPS;
- a university server;
- Render, Railway or Fly.io;

Then run `node server.js`. Put it behind HTTPS (most hosts do this for you).

**Important: the annotations folder must be on persistent storage.**
- On services whose disk is wiped on every deploy or restart (e.g. Render's free plan), mount a persistent disk and set `ANNOTATIONS_DIR` to it.
- Back the folder up from time to time.

Static hosts (GitHub Pages, Netlify without functions) cannot run it: they cannot save files.

## How saving works

- Everything is saved automatically:
  - about a second after each change;
  - every 15 seconds while a stopwatch runs;
  - when the tab is hidden or closed.
- The header shows "Saved hh:mm:ss", or "Not saved: retrying" if the server cannot be reached.
- A copy is also kept in the browser. If the server was unreachable, the copy is sent again on the next visit.
- The server writes each file atomically (temporary file, then rename). It merges per problem by the latest change, so two open tabs of the same labeler do not lose work.
- **Deleted labelers:** `DELETE /api/annotations/<file>` erases the file. Saves from a page opened before the delete are refused (410), and a browser's copy of a deleted file is never sent again.
- **Labeler list:** `GET /api/labelers` returns the names (and file names) of everyone with a file, for the menu. A new labeler's file is created as soon as they press Continue.
- **Names:** a name becomes a file name of letters, digits, `-` and `_`, in lower case ("Aashish Dhakal" → `aashish_dhakal_annotations.json`). The same name always opens the same file.
- **Download:** "Download my file" in the header downloads the labeler's own file.

## The annotations file

```json
{
  "labeler": "Aashish",
  "file_name": "aashish",
  "schema": 2,
  "created": "2026-12-03T22:01:13.420Z",
  "updated": "2026-12-03T23:15:02.118Z",
  "sample": {"n": 100, "seed": 2026, "problems_file_sha1": "…"},
  "last_card": 12,
  "problems": {
    "151389": {
      "card": 1,
      "practices_order": ["Representing", "Procedural Fluency", "Justifying and Proving"],
      "top_practice": "Representing",
      "wrong_answers": {
        "1": {"wrong_answer": "196", "letters": null, "students": 4, "students_without_help": 3, "error_type": "practice",
              "practice_steps": [{"practice": "Representing", "status": "incorrect"},
                                 {"practice": "Procedural Fluency", "status": "correct"},
                                 {"practice": "Justifying and Proving", "status": "not_reached"}]},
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
- **`error_type`:** `practice`, `guess`, `not_applicable` or `unsure` (can't tell).
- **`practice_steps`:** for a practice error, one entry per practice in `practices_order`, in that order. `status` is `correct`, `incorrect`, `not_reached` or `unsure`. It is empty for the other error types. Wrong math facts count as practice errors (Representing or Procedural Fluency).
- **`seconds`:** the total time on the problem while its card was shown and the window was focused. `sessions` are the separate stretches; the last one of a visit ends at its last save.
- **`done`:** true when the problem has a practice order, a top practice among them, and, for every common wrong answer, an error type (for a practice error, a status for every practice). The page warns, but does not block, when a practice error has no practice marked incorrectly done.
- **`sample.problems_file_sha1`:** identifies the exact problems file the labels refer to.
