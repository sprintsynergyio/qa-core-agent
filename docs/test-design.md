# Test design

`npm run design` reads a requirements document and writes a test plan, manual test cases and the questions the requirements leave open. It needs no browser and no running site.

It is a separate command. It is not a stage of `npm run explore`, it writes no run-report, and an explore run does not read its files. See invariant 94 in `CLAUDE.md` for the rules it is held to.

## Run it

```bash
npm run design -- --srs requirements.md --url https://staging.example.com
```

| Option | Meaning |
|---|---|
| `--srs <file>` | The requirements document: `.md`, `.txt`, `.pdf` or `.docx`. Required. |
| `--url <site>` | The site the requirements describe. Its host names the project folder, the same one an explore run of that site uses. |
| `--project <name>` | A project name, when there is no site yet. Give this or `--url`. |
| `--template <name or dir>` | The document layout. Default `default`. |
| `--name <title>` | The document title. Default: the file name in words. |
| `--features a,b` | Design only these features of the requirements map. |
| `--model <id>` | The model. Default: `QA_CORE_TEST_DESIGN_MODEL`, else `claude-sonnet-4-6`. |
| `--ceiling <usd>` | Stop before a model call that would start past this spend. Default: `QA_CORE_TEST_DESIGN_CEILING`, else 2.00. |
| `--out <dir>` | Write the three files here. Default: `output/<project-slug>/design/<id>/`. |
| `--rebuild-srs-map` | Read the requirements again and do not reuse the cached map. |

Prefer `--url` when the site exists. The requirements map is cached per project and per document, so a design and an explore run of the same site and the same document share one map and one set of requirement ids (R1, R2, ...). With `--project` the design gets its own map.

## What you get

`output/<project-slug>/design/<id>/`:

- `test-plan.md`: what is tested, scope, prerequisites, test data, the open questions, the requirements without a test case, and a table of every requirement with the cases that check it.
- `test-cases.md`: one section per area, highest risk first, then the flows that cross areas.
- `test-design.json`: the design as data, the notes on what was dropped or changed, and the cost of every model call.

A second design of the same document gets a new folder. Nothing is overwritten.

## What the model writes and what the code decides

The model writes the cases and the questions: one call per feature, at most one follow-up per feature for requirements still without a case or a question, and one overview call.

The code does the rest, and its word is the one printed:

- **Ids.** Case ids (a short prefix per area and a number) and question ids (Q1, Q2, ...) are assigned by the code.
- **Requirement ids.** Whatever form the model writes (`r3`, `Rule 3`, `[R3]`) is read as R3. A citation of a requirement that does not exist is dropped and noted.
- **Coverage.** A requirement has a test case only when a case written to check it cites it. An edge case or a cross-area flow that passes through a requirement does not count. A requirement with only a question reads `open question Qn`.
- **What a citation is worth.** Every case says whether it shows the system accepting or refusing. A case that shows valid input being accepted does not check a requirement that states a refusal ("rejects", "shows an error", "an empty required field"), so that citation is dropped and noted. If no other case checks the requirement, it is asked for once more, and it reads `no case written` when the answer is another accepting case. Only this direction is judged, and only for requirement cases.
- **Assumptions.** A detail a case states that the requirements do not give (an amount, which field is used, the name of a control, where something happens) is one `Assumption:` line in the notes. The code writes none itself: a case that names a question and states no assumption shows `Open question: Qn` alone.
- **Numbers nothing backs.** A number in a case's scenario or expected results that none of its requirements, assumptions, steps, prerequisites or test data holds is named in a note with the case id. "Increases by 1" for a requirement that says "increases" is the shape. Digits only, and edge cases are not read.
- **Order.** Areas by the model's risk order, cases by risk, a requirement case before an edge case of the same risk.
- **What is not written.** A case with no scenario, no step or no expected result is left out and noted.

The notes are printed at the end of the run and kept in `test-design.json` under `warnings`.

## When it stops

The command stops, prints what it spent and writes no document when:

- the model's answer for a feature cannot be used twice in a row,
- an answer is cut off at the output limit,
- the account runs out of credit or the API keeps failing,
- the model is not in the price table (refused before any call),
- the spend has reached the cost ceiling. The ceiling covers the requirements map and every design call, and it is checked before each call.

Before any model call it also checks that the requirements file exists, that a project is named, that the template is valid and that the ceiling is a positive number.

A design stopped by the ceiling loses what it spent. Raise the ceiling, or design a large document a few features at a time with `--features`.

## Your own layout

A template is a folder with two files:

- `template.json`: the case table's columns, the questions table's columns, the section heading and the name of the last section.
- the plan file it names (default `test-plan.md`): your text, with placeholders in double braces.

Start from the shipped one:

```bash
mkdir -p .qa-core/templates
cp -R templates/test-design/default .qa-core/templates/my-team
npm run design -- --srs requirements.md --url https://staging.example.com --template my-team
```

`.qa-core/` is ignored by git, so a private layout is never committed.

Case column fields: `id`, `scenario`, `prerequisites`, `steps`, `expected`, `rules`, `notes`, `risk`, `kind`, `testData`, `feature`, `blank`. Use `blank` for a column a tester fills in later.

Question column fields: `id`, `rule`, `feature`, `question`, `blank`.

Plan placeholders: `title`, `description`, `source`, `date`, `summary`, `scope`, `outOfScope`, `prerequisites`, `testData`, `testPlanFile`, `testCasesFile`, `questions`, `uncovered`, `traceability`.

A template can rename, reorder and add blank columns. It cannot hide what a reader has to see. These are refused when the template loads:

- a case table with no column for `id`, `scenario`, `steps`, `expected`, `rules` or `notes` (assumptions, open questions and the edge-case label are written in `notes`),
- a questions table with no `question` column,
- a plan file with no `questions` or no `uncovered` placeholder,
- an unknown column field or an unknown placeholder.

A questions table with no `id` column prints the id before the question text, because the cases point at it.

## What it does not do

- It does not run anything. No case here was executed against a system.
- It does not prove that nothing was invented. The model is told to keep to the requirements' own words and to write every other detail as an assumption, and the code names a number nothing backs. A field name or a mechanism the model made up is not something the code can see. Read the cases before you hand them on.
- It does not read Jira or Confluence, and it does not publish anywhere. It reads one file and writes three.
- It does not update a design when a question is answered. Run it again on the updated document.
- Case ids are not stable between two designs of the same document.
