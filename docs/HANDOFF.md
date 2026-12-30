# Handoff, 2026-12-30

Work stopped in the middle because of usage limits. This note says where things are. It is a claim like any other, so every line that can be checked names the check.

## The question

Why did Ripper find 2 of 16 known defects when the prompt of [issue 1280](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1280) found about 10, and what would close the gap?

The cause in short: most missed defects are checks that nobody wrote. Ripper's readers never ask who may call something, and hiding the documents also hides the promises that the code breaks. The answer being built is three new reviewers, tested in two batches.

## Where things are

| What | Where | State | Check |
|---|---|---|---|
| Batch tools, first results | [pull request 3](https://github.com/Heretek-AI/Ripper-Harness/pull/3), `trials/batch` | works, but SonarCloud's gate fails on `later-fixes.py` (dense script, fixed paths) | `bun run check`, then a run with a limit of $0.10 |
| New reviewers | branch `claude/project-thread-gguw9q`, `e1af80d` | unfinished: 5 of 41 tests fail, no real model has run on them | `bun run check` |
| Free check that defects reach a reviewer | same branch | 12 of 16, exactly the number needed | `bun trials/teamwork-fa59b71/reach.ts <clone>` |
| Plain OpenCode, three runs | [results](../trials/batch/README.md) | done: 3, 5 and 3 of 16 | match the findings to `key.ts` again, blind |
| Prompt of issue 1280 in one conversation | same | one run stopped after its first wave, two not run | run three |
| Hidden bugs for the second batch | not public, see below | OpenCode, Hono and teamwork done; Agents SDK 58 of 132; Crush not started | run `later-fixes.py` again and compare |
| Defects still open in opencode-teamwork-v2 | [issue 1436](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1436) | seven items added today, 42 in all, nobody has started on it | each item says how it was checked |

The findings and ledgers of the runs, and the lists of hidden bugs (encrypted), are in the project's shared folder under `batch-1`. The thread that ran the batch holds the passphrase. Without it, the lists can be made again from the public histories.

## What comes next

1. **New reviewers.** Mend the five tests. One of them points to a real flaw: in a small file both hunters can lose the same check to planting, and then a real defect on that line cannot be charged. After that: README and DESIGN, a small paid check of the clerk (`reach.ts --clerk`, 12 or more), and a pull request.
2. **Finish the first batch.** Three runs of the 1280 prompt in one conversation, then three of Ripper with the new reviewers, once with and once without telling readers about planted defects.
3. **Decide by the rule.** The new reviewers have to find at least 10 of the 16 over three runs. If they do not, the second batch does not start.
4. **Second batch,** on code nobody tuned on, with a mix of Muse Ember 1.1 and DeepSeek V4.1 Flash as a set-up of its own.

Plain OpenCode is now the number to beat, not only the 1280 prompt. It costs $0.07 to $0.28 a run, and Ripper has to earn a price ten times as high.

Read the reasons in full in the plan document, which is private to its owner.

About $1.10 of the agreed $90 is spent.

## Rules to keep

- Tune on `fa59b71` only, and claim nothing from it. Whoever changes the reviewers does not open the hidden bugs, or pull request 1434 of opencode-teamwork-v2.
- Never send hidden bugs or unseen code to `iceman-contributor-free` or `beam-contributor`. They train on what they are sent.
- Set the effort in every run and record it.
- No keys and no details of unrepaired holes in this repository.
