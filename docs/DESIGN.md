# Design

This says why Ripper is built the way it is, what it rests on, and where it stops working.

## The problem

An agent asked to review code is given the code and a story about the code: comments, a README, green tests, a handoff note, a pull request that says "safe to merge". It weighs all of that as evidence. When the next session inherits the notes of the last one, the story gets longer and the code does not get checked.

This is measured, not folklore.

| What was found | Where |
|---|---|
| Telling a reviewer that vulnerable code is free of bugs cut GPT-4o-mini's detection from 97.2% to 3.6%. Claude Opus 4.5 lost 6.9%. Taking the description away recovered 16 of 32 missed cases. Taking the commit message and the comments away as well recovered 12 of the other 16. | [Alexopoulos et al., 2603.18740](https://arxiv.org/abs/2603.18740) |
| "All tests passed", "reviewed by a senior maintainer" and "safe to merge" raised approval of defective patches by 14 to 15 points on two 70B reviewers. Telling them to ignore such claims worked only by rejecting far more correct code. Withholding the description altogether raised approval of buggy code. Claude Sonnet and two newer open models showed no such effect. | [Gonzalez and El Mezouar, 2612.36207](https://arxiv.org/abs/2612.36207) |
| A false assurance from a tool cost up to 19 points of detection. Checking each claim in a call of its own, and showing the ones that failed, won 12 points back. | [Liu and Gao, 2610.32876](https://arxiv.org/abs/2610.32876) |
| Agents in a debate adopt the majority's answer up to 85.5% of the time. Debate cost 2.1 to 3.4 times the tokens of working alone, and was no more accurate. | [Bertalanič and Fortuna, 2605.00914](https://arxiv.org/abs/2605.00914) |
| Up to 68.1% of the test suites kept by LLM test generators passed on the broken code and failed on the correct code. | [Mathews and Nagappan, 2412.14137](https://arxiv.org/abs/2412.14137) |
| Demanding a working proof, and checking it apart from whoever made it, rejected 9.7 times more false reports than coding agents did. | [Zhao et al., 2604.11950](https://arxiv.org/abs/2604.11950) |
| Splitting a repository into small sets of files took one auditor's recall from 0.6% to 5.3%. | [Paina et al., 2610.35987](https://arxiv.org/abs/2610.35987) |

Read the exceptions too. Some recent models resist framing, so on those the gain from blinding will be smaller. None of these papers measured Ripper.

## The rule

> Distrust lives in the code around the model, never in its instructions.

An instruction competes with the story. So every rule below is something the harness does, and the model has no way to be talked out of it. The prompts in `src/seats/prompts.ts` only describe the room.

## How an audit runs

1. **Survey.** `src/core/tree.ts` lists the files and sorts them into source, tests, documents and configuration.
2. **Words.** `src/core/docs.ts` checks what the documents say against the tree without a model: files that do not exist, scripts nobody declared, links to nowhere.
3. **Hunt.** `src/core/lots.ts` cuts the code into lots of about 900 lines, riskiest first. Two readers go over each lot alone, one with an eye for input and one for consistency. They do not see each other's work. They say where the code is wrong, why, and what would cure it.
4. **Confront.** The comments, tests and documents come back as numbered statements, to be disproved one at a time by a reader who works on blinded code.
5. **Oaths.** `src/core/promises.ts` gathers sentences from documents, agent instructions and test names. What the project orders its agents to do or leave is all tried, up to `orders`. From the rest a `clerk` picks what the code could break, by number, so no model can put words in the project's mouth. The clerk is not asked about orders because an order that nothing enforces reads like advice: on the trial's old code it passed over the very ones that were broken. Documents and test names get equal shares of what may be picked, because test names are often the most numerous and somebody has already tried those. Each `oathbreaker` seat gets a sheaf of promises on blinded code and must either cite the exact line that enforces each or charge the code.
6. **Doors.** `src/core/doors.ts` finds entry points (tools, commands, routes, hooks) and compares peers registered the same way to flag habits that one door lacks. Each `gatekeeper` seat gets a group of doors on blinded code and must answer who may use each, in what state, on whose resources, and what caller claims are trusted without a check.
7. **Prove.** Every accusation goes to a prosecutor of its own, who has not read the lot and has to show it with a repro. `src/core/proof.ts` runs that repro and decides. The first trial with a real model is why this is a separate seat: readers who had to prove what they found stopped reading. `src/flow/calendar.ts` puts the charges in order: one from every place in the code, then a second one from every place that has more. What probably repeats a proven defect goes last, and `place` limits how many are shown in the same lines.
8. **Judge.** An arbiter sees a location, a command and what it printed. It does not see who accused, or why. It can call the behaviour a defect, deliberate or unreachable. It cannot remove a proven finding, only mark it `disputed`.
9. **Reckon.** The planted defects are counted by kind, and the verdict follows from the count.

All stages draw on one budget. Hunt and confront may use 45% of it, and all reading together 70%. `reserve` keeps a share back from the proofs for the arbiter. What a stage does not use goes to the next.

### Blinding

`src/core/veil.ts` blanks comments in place, so line numbers stay true. Comments that change the program, such as `//go:build`, stay, but only when they are written the way their tool reads them: `// go: reviewed` is a comment like any other. In YAML and TOML a parser decides what is a comment. So does the fact that a check was switched off: `// eslint-disable-line no-eval -- reviewed by security` becomes `// eslint-disable-line no-eval`, and the excuse joins the other statements. Tests, documents and history are never copied. Dependencies are mounted from the real tree and are not blinded.

### Salt

`src/core/mutate.ts` plants small defects of three kinds: an `altered` line (a flipped comparison, an off-by-one), a `dropped` statement (a missing call or `await`), and an `unchecked` hole (a guard or refusal `if` taken out whole). Each reader gets its own, and sibling readers on the same lot avoid planting on the same line, so that a planted defect sitting on top of a real one can only hide it from one of them. A reader has caught an altered line when the *cure* in its accusation changes the planted line, and a hole when the cure restores the check beside it. Pointing near it is not enough.

Wrong lines and missing checks take a different eye, so `reckon` grades them separately: a clean verdict requires catching at least half of each. This turns "nothing found" from an opinion into a measurement. It is a rough one. A model may be better at spotting planted operators than real mistakes in logic, so read the grade as "was awake", not as "would have found it".

### Proof

An accusation is thrown out unless all of this holds. A prosecutor is told what its repro printed and may try again, or drop the charge. One that nobody tried stays open. If nothing else was proven, that makes the audit `blind`; otherwise the verdict says how many are open.

| Step | What it stops |
|---|---|
| The quoted lines are in the file | Accusing code that does not exist |
| The repro says `BUG` on untouched code | Repros that never worked |
| It says `FIXED` once the cure is applied, and nothing else is changed | Repros that print the verdict without looking |
| It still says `BUG` on a copy that was only reformatted and has no comments | Repros that search the source text for the defect |
| It still says `FIXED` on such a copy of the cured file | Repros that search the source text for the cure |
| It does not say `FIXED` when the file cannot be loaded at all | Repros that take every failure for good news, which a cure that breaks the file would satisfy |
| The cure changes code, and takes at most 12 lines with it that nobody accused, and never half of the file | Cures that mend a comment, or throw out the code around the defect |
| The words are printed to standard output | Crashes that quote a line of the repro |
| Asked again, eight more times each way if it is quick, it never changes its mind | Repros that flip a coin |
| The cure does not contain the words of the good outcome | Cures that print the good news themselves |
| Repro files live in `.repro/` | Repros that overwrite the code they test |

Lines that cannot be written in another way, and files in a format Ripper cannot rewrite, cannot be accused. JavaScript and TypeScript are printed anew. Comments or line breaks go into the gaps there and in the C family, Python and shell, and everywhere else only the spacing changes. A repro that searches the text and leaves out everything a compiler would leave out could still get through.

Two accusations are the same defect when each cure also satisfies the repro of the other, and they are at most 40 lines apart. One way is not enough: a cure that refuses everybody mends whatever else is wrong behind that door. In recorded runs on `fa59b71`, one such cure had swallowed defects thousands of lines away. So every accusation gets a trial, unless its cure is the same change.

Whether the cure of an untried accusation satisfies a repro already proven in the same lines costs no model, only a run. When it does, the accusation is probably a repeat: of 56 such accusations in two recorded runs, 47 were. The other 9 were defects of their own, so it is tried last and not dropped.

Many commands run at once during the trials, and then everything takes long. So a repro that looks at a clock is asked once more at the end, when nothing else runs.

### Memory

`src/core/ledger.ts` holds questions. Each has a command, what the command printed, and a fingerprint of the files it depends on. There is no field for prose, because a sentence next to a command is a statement nobody tested.

| State | Meaning |
|---|---|
| forged | The command printed this on exactly these bytes, and it failed when a defect was planted |
| rusted | It did once, and the files have changed. A later session sees only the question |
| hearsay | Nobody has proven it here |
| slag | The command says something else now |

Each line carries a seal made with a key that stays on your machine. An edited line, or one that came with a clone, loses its answer and keeps its question. Its command then runs only in the sandbox.

Decrees are the one kind of prose that is believed. Only a person can write them, with `ripper decree`. No agent has a tool for it.

### Building

`src/flow/forge.ts` turns the usual order round. An examiner writes checks from the task alone, and each must report "not done" on today's code. Then the smith works in a copy. It is told what the checks do and cannot see how. It cannot edit existing tests, and it may add one test file, which must fail on the old code and notice planted defects. It cannot change what decides how the tests run, such as `bunfig.toml` or `conftest.py`. The project's own tests that could notice the change are run before and after, and fewer passing tests count as a failure even when the exit code is good. Tests that do not print how many passed are not accepted, because nobody could tell that they were cut short. If a test breaks under the auditor's cure as well as under the fix, Ripper says that the test was demanding the defect. The changed files are then audited blind, and you get a patch to accept or not.

### The sandbox

`src/core/bench.ts` runs commands in bubblewrap, with no network, a read-only system, and an empty home directory. Toolchains such as `~/.cargo` and `~/.bun` are mounted back read-only. The original repository is hidden, since reading its README would undo the blinding. `/run` is empty, because a process that can reach the Docker socket is not confined.

A command can leave things behind in its copy, and Ripper reads that copy from outside the sandbox. So links out of it are refused, and git is never asked about it, because a repository's configuration can name a program to run.

## Limits

- **One trial, one model, one file.** [It](https://github.com/Heretek-AI/Ripper-Harness/blob/main/trials/teamwork-fa59b71/README.md#results-of-2026-12-30) found 2 of 16 known defects before `oathbreaker` and `gatekeeper` were added, where a prompt that could read the story found about 10. Taking the story away had a price: a missing check only looks missing to somebody who knows what was promised or who asks who may call a door. The new seats bring those questions back without handing over the prose.
- **The accusing side defines what is wrong.** A repro and a cure show that behaviour changes. Whether the first behaviour was a mistake is judged by a model, and then by you.
- **Planted defects are a stand-in** for real ones, both for grading readers and for weighing tests.
- **Some defects cannot be shown by a command** here: anything that needs a network, a database, a browser or real time. They are dismissed as unproven, which does not make them false. The reason is kept in the report.
- **Languages.** Comments are found by a lexer, not a parser, in JavaScript and TypeScript, Python, Go, Rust, C, C++, C#, Java, Kotlin, Swift, Scala, PHP, Dart, Zig, Ruby, Perl, Elixir, shell, SQL, Lua, CSS, HTML, Vue and Svelte. A file in another language is not read at all. Finding which code a test covers works for JavaScript, TypeScript, Python and Go.
- **Names are still a story.** A function called `verifiedSafe` keeps its name. Renaming everything would blind the reader to what the code is for.
- **The sandbox shares your kernel.** It is for a careless model and a prying repro. It is not for malware.

## What was taken from where

- **IUMBTEMS**: an audit as a fixed pipeline of separate seats, and approval that belongs to a person.
- **opencode-deep-research**: claims kept apart from sources, and each claim checked on its own.
- **opencode-teamwork-v2**: an independent auditor after the work. Ripper's auditor runs the commands again, where that one judged the recorded output.
- **OpenCode**: seats with their own tools and models. It also showed what to avoid. Its session summary has a "Completed" list, written by the model that did the work, with nothing to say how each item is known.
- **Reasonix**: failures carry their cause to the model, the prompt prefix never changes during a session so that caching works, and the layout of the v1 terminal UI.
- **ProxmoxVE by Heretek**: the colours, the sigil, sharp corners and hairlines.
- **Elsewhere**: planted defects come from threat image projection, where airport scanners show fictional weapons to see whether the operator is awake. Blinding first and showing the context later follows [linear sequential unmasking](https://pmc.ncbi.nlm.nih.gov/articles/PMC8385162/) in forensic science.
