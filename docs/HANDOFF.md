# Handoff, 2026-12-31

**[issue 6](https://github.com/Heretek-AI/Ripper-Harness/issues/6) is the full and newer version of this note:** what to do next, the commands, the money and the rules.

The first batch is done and did not meet its rule, so the second one has not started. This note says where things are. It is a claim like any other, so every line that can be checked names the check.

## The question

Why did Ripper find 2 of 16 known defects when the prompt of [issue 1280](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1280) found about 10, and what would close the gap?

The cause in short: most missed defects are checks that nobody wrote. Ripper's readers never ask who may call something, and hiding the documents also hides the promises that the code breaks. The answer so far is a set of new reviewers. They notice 11 of the 16 over three runs, and Ripper proves 7 of those, because it stops proving in one part of the code after 8 defects. Plain OpenCode finds 6 for a thirtieth of the price.

## Where things are

| What | Where | State | Check |
|---|---|---|---|
| Batch tools and results | [pull request 3](https://github.com/Heretek-AI/Ripper-Harness/pull/3), `trials/batch` | done; `later-fixes.py` was rewritten since its lists were made and has not been run again | `bun run check`, then a run with a limit of $0.10 |
| New reviewers | `main`, from pull request 4 | merged, and three audits have run with a real model | [results](../trials/batch/README.md) |
| All runs of the first batch | [results](../trials/batch/README.md) | done: Ripper 7 of 16 over three runs, plain OpenCode 6, prompt of issue 1280 5 | match the findings to `key.ts` again, blind |
| Repair of the order of trials | [pull request 5](https://github.com/Heretek-AI/Ripper-Harness/pull/5), a draft | the first batch is to be asked again with it. Two of three audits were stopped at a fifth of their proofs and can go on from the recordings | [the retest](../trials/batch/README.md#the-retest-that-was-stopped) |
| Hidden bugs for the second batch | not public, see below | OpenCode, Hono and teamwork done; Agents SDK 58 of 132; Crush not started | run `later-fixes.py` again for Hono, Agents SDK and Crush, and the scripts named in [its notes](../trials/batch/README.md#hidden-bugs-from-later-fixes) for OpenCode, then compare |
| Defects still open in opencode-teamwork-v2 | [issue 1436](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1436) | seven items added today, 42 in all, nobody has started on it | each item says how it was checked |

The findings of the runs, Ripper's reports, the blind matches, and the lists of hidden bugs (encrypted) are in the project's shared folder under `batch-1`. The thread that ran the batch holds the passphrase. Without it, the lists can be made again from the public histories.

## What comes next

1. **Finish the retest of pull request 5.** Ripper set about 70% of its charges aside in both complete audits. The repair tries one charge from each place before a second one from any. The recorded answers are in the shared folder and can be replayed (`REPLAY`), so little more than the proofs costs money. Without the limit, 9 of 16 were proven of the charges that match, so this may still miss 10.
2. **Take `prove-part.ts` out when pull request 5 is merged.** It uses the setting `theme`, which that pull request removes, so the type check fails with both.
3. **Second batch,** on code nobody tuned on, with a mix of Muse Ember 1.1 and DeepSeek V4.1 Flash as a set-up of its own. It starts when the rule is met, or when the owner of the budget decides otherwise.

Things in Ripper worth a look, seen in these runs:

- A stage waits for its slowest seat, and some seats use up all their turns without closing.
- Stopped while it proves, Ripper writes no report, though it says that it always does. Pull request 5 repairs that. With `--json`, a stopped audit still prints nothing.
- A repro that measures time can be proven on a busy machine and nowhere else.
- Readers catch about 84% of planted changed lines and a third of removed checks.

Plain OpenCode is the number to beat, not only the 1280 prompt. It costs $0.07 to $0.28 a run, and a complete audit costs about $5.

Read the reasons in full in the plan document, which is private to its owner.

About $30 of the agreed $90 is spent, $4 of it on the retest. The first batch was planned at $15, and Ripper's audits made the difference: they charge three times as much as before.

## Rules to keep

- Tune on `fa59b71` only, and claim nothing from it. Whoever changes the reviewers does not open the hidden bugs, or pull request 1434 of opencode-teamwork-v2.
- Never send hidden bugs or unseen code to `iceman-contributor-free` or `beam-contributor`. They train on what they are sent.
- Set the effort in every run and record it.
- No keys and no details of unrepaired holes in this repository.
