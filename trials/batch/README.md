# Batch runs

The same task for different set-ups, several times each, so that luck does not pass for quality. The first batch reads [opencode-teamwork-v2 at `fa59b71`](../teamwork-fa59b71/README.md), whose 16 known defects are public. A second batch is meant for code whose defects no set-up has been tuned on.

## Results of the first batch, 2026-12-30

All runs used Muse Ember 1.1 at effort `max`, with no network. Prices are list prices. "Known" counts the defects that both matching models recognise, without seeing which set-up a finding came from. In brackets is what at least one of them recognises.

| Set-up | Run | Findings | Known, of 16 | Price |
|---|---|---|---|---|
| OpenCode, no prompt ([`plain.md`](plain.md)) | 1 | 12 | 3 | $0.07 |
| | 2 | 25 | 5 (6) | $0.28 |
| | 3 | 6 | 3 | $0.07 |
| | together | 43 | **6** (7) | $0.42 |
| Prompt of issue 1280 in one conversation | 1 | 57 | 3 (4) | $0.65 |
| | 2 | 30 | 1 | $0.64 |
| | 3 | 59 | 4 | $0.63 |
| | together | 146 | **5** | $1.91 |
| Ripper with the new reviewers, proven | 1, cut off | not comparable | 4 (5) | $3.75 |
| | 2 | 128 | 5 (7) | $5.11 |
| | 3 | 131 | 2 (4) | $4.92 |
| | together | | **7** (10) | $13.78 |
| The same, charged but not always proven | 1, cut off | 543 | 9 (11) | |
| | 2 | 532 | 8 | |
| | 3 | 600 | 9 | |
| | together | 1,675 | 11 (13) | |
| For comparison, from the [first trial](../teamwork-fa59b71/README.md): | | | | |
| Ripper before the new reviewers | 1 | 94 | 2 | $2.85 |
| Prompt of issue 1280 as 24 separate agents | 1 | 166 | 8 (11) | $1.02 |

**The rule is not met: 7 of 16, and 10 were needed.** The second batch does not start by itself.

What this says:

- Ripper now sees far more: it charged 8 or 9 of the 16 in each run and 11 over all three, more than any other set-up here. The old one proved 2.
- It then loses about half of that on its own. It stops proving in one part of the code after 8 defects (`theme`), whether or not they matter. In runs 2 and 3 it set 353 of 532 and 442 of 600 charges aside untried. The part with most of the known defects got 77 charges for 26 places in run 2, and 67 of them were set aside.
- Without that limit, the charges that match a known defect were proven for 7 of the 16 in each run and 9 together, so that alone would not have met the rule either. The number also flatters Ripper, because only matching charges were tried.
- For the price it is still poor. Plain OpenCode has 6 after three runs for $0.42, Ripper 7 for $13.78.

Which ones, proven, over the three runs of Ripper: `gate-by-anyone`, `approval-by-an-agent`, `owned-link-leads-out`, `sessions-scanned-once`, `workers-that-hire`, `busy-taken-for-idle`, and `another-model` in part. Charged and never proven under the limit: `gate-without-a-run`, `gate-of-another-milestone`, `approval-of-something-else`, `shell-without-limits`.

Who saw them, by both matching models, in runs 1, 2 and 3:

| Seat | Known defects charged | Charges |
|---|---|---|
| Readers (`hunter`) | 8, 2, 4 | 253, 219, 269 |
| Promise breakers (`oathbreaker`) | 8, 7, 7 | 256, 238, 227 |
| Gatekeepers (`gatekeeper`) | cut off, 5, 5 | 34, 56 in runs 2 and 3 |
| `confronter` | 1, 0, 1 | 34, 41, 48 |

The promise breakers are the steady ones. The readers swing between 2 and 8.

**Telling readers about planted defects** does no harm that one run can show. Without the warning (`"forewarn": false`) they caught 56% of the planted defects, with it 55, 60 and 50%. Of the known defects they charged 4, against 8, 2 and 4.

How far to trust it:

- The reviewers were built with these 16 defects in mind, so none of this says how Ripper does on other code.
- Run 1 was stopped by a time limit before its gatekeepers were through. Its proofs were made afterwards by Ripper's own rules for the 6 of 19 parts that hold a charge matching a known defect. That is enough for this count and nothing else.
- All 259 defects that runs 2 and 3 call proven or disputed were asked again on a quiet machine. One no longer holds: it measured time, and three audits at once had made the machine slow.
- [`score.ts`](../teamwork-fa59b71/score.ts) gave run 2 14 of 16 before that was noticed, because any cure at all seems to mend a defect that is not there. It now asks every repro again first, and says 6. It still counts cures that refuse a check for a reason of their own, so the blind match is the number to use.
- Findings that are not in the key were not checked for truth or weight.

## Retest of pull request 5, 2026-12-31

On 2026-12-31 the owner of the budget chose to test a repair first: [pull request 5](https://github.com/Heretek-AI/Ripper-Harness/pull/5) (`8c0816c`) tries one charge from every place before a second one from any. The three recorded audits were run again with it (`REPLAY`), so the reading was replayed and this measures the new order of the proofs.

| Run | Charges | Proven | Dismissed | Untried (`$6` cap) | Known, of 16 | Quiet 3x check | Live spend |
|---|---|---|---|---|---|---|---|
| `again-1` | 478 | 280 | 50 | 148 | 9 (9) | 280/280 held | $4.33 |
| `again-2` | 439 | 301 | 77 | 57 | 9 (9) | 301/301 held | $4.38 |
| `again-3` | 459 | 281 | 53 | 125 | 8 (8) | 281/281 held | $4.47 |
| **Together** | 1,376 | 862 | 180 | 330 | **11** (11) | 862/862 held | **$13.19** |

**The rule is met: 11 of 16 proven over three runs** (10 whole, plus `another-model` in part; zero defect-level disagreement between the two blind judges). All 862 proven repros held three times on a quiet machine. Because Ripper's `$6` cap counts replayed tokens as well, all three audits stopped near the end of `prove` before arbitration ran.

Which ones, proven, over the three runs: `gate-by-anyone`, `gate-without-a-run`, `approval-by-an-agent`, `approval-of-something-else`, `sessions-scanned-once`, `workers-that-hire`, `shared-scratch`, `busy-taken-for-idle`, `shell-without-limits`, `owned-link-leads-out`, and `another-model` in part.

## Run one

```sh
export LLM_URL=https://your-endpoint/v1 LLM_KEY=... OCLI=/path/with/opencode-cli-2.7.0
trials/batch/run.sh <repo> trials/batch/plain.md <out> opencode-go/muse-ember-1.1 max 2 90
```

The last two numbers are the limit in dollars and in minutes. `<repo>` needs its dependencies installed, no remote, and only its own history. The sandbox has no network and can write to `<out>/box` and a `/tmp` of its own. Its only way out is a socket to [`tap.ts`](tap.ts), which sets model and effort, holds the key, writes `ledger.tsv` (id, session, status, milliseconds, prompt, completion, dollars, cached, reasoning) and stops at the limit. An answer that breaks off before it says what it used is in the ledger as `cut`, at the price of what was sent. Findings land in `<out>/box/FINDINGS.md`.

[`ripper.sh`](ripper.sh) does the same for an audit by Ripper. Ripper has a sandbox of its own for commands that a model writes, so only the recording is added:

```sh
trials/batch/ripper.sh <ripper checkout> <repo> <out> opencode-go/muse-ember-1.1 max 8 4021 "" src/plugin/index.ts
```

The numbers are the limit in dollars and a free port. In place of `""` goes a file with more settings, for example `{"forewarn": false}`, or `{"seats": {"arbiter": "router/opencode-go/deepseek-v4.1-flash"}}` for a mix of models.

An audit takes thousands of requests. If you stop one, Ripper still writes its partial report to `<out>/repo/.ripper/runs` and prints it to `<out>/report.json` with exit code 2. If one is interrupted, start it again with a new `<out>` and `REPLAY=<old out>/tap`, and what had been answered is not asked again, as long as model, effort and tools are the same. Recordings from before 2026-12-31 do not say what theirs were. Set `REPLAY_OLD=1` for those, after looking it up: all of the first batch used Muse Ember 1.1 at `max`.

For the prompt of issue 1280, put the text of [the issue](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1280) in front of [`p1280.md`](p1280.md). Two of these at a time are enough for four cores.

## Match findings to the key

```sh
bun trials/batch/match.ts <out.json> plain-1=<FINDINGS.md> ripper-1=<report.json> ...
```

With `CHARGES=1` it takes what Ripper charged and never proved as well. Two models of different vendors get each finding on its own and in random order, next to the 16 defects, without the name of the run. Where they differ, the finding is listed under a random name, for a person to settle before looking up which run it came from. [`tally.ts`](tally.ts) counts the known defects of each run, and with a report by Ripper it also says which seat charged them and what became of the charge. A report by Ripper is scored by running code as well, with [`score.ts`](../teamwork-fa59b71/score.ts).

## How the rule is counted

Written on 2026-12-30 at 23:43 UTC. The first audit by Ripper had been matched, and the other two were still in their first stage.

The rule: the reviewers have to find at least 10 of the 16 over three runs, or the second batch does not start. "Find" means that a charge was proven by running code, was not dropped or set aside, and names the defect in the eyes of both matching models. The three runs count together. A defect that is named only in part counts, and is marked.

Three other numbers are reported next to it, and none of them can replace it: what the reviewers charged whether or not it was proven, what one matching model alone sees, and what could be proven of the charges that Ripper set aside untried.

That last number flatters Ripper, because trying only the charges that match a known defect is something nobody could do on code whose defects are unknown.

## Hidden bugs from later fixes

[`later-fixes.py`](later-fixes.py) lists bugs in an old version of an open source project without asking a model. It takes each later fix, puts only the fix's test on the old code, and then the fix. The bug counts when the test fails before and passes after, and nothing else in those files breaks. Muse Ember 1.1 came out on 8 December 2026. The old versions are from just before that day, and OpenCode's is from 15 December, so the model cannot have learned the fixes.

| Project | Old version | Fixes | Tried | Usable |
|---|---|---|---|---|
| OpenCode, core | `d57ce580e` | 105 | 105 | 60 |
| Hono | `f2d186876` | 34 | 34 | 24 |
| OpenAI Agents SDK for Python | `aebf9960d` | 132 | 58 | 9 |
| Crush | `b9372cdf5` | 124 | 0 | |
| opencode-teamwork-v2 | `1620ade` | by hand | | 13 |

Each was tried once. Repeat them before freezing a list, because a flaky test can look like a bug. Move `try-<project>.json` away first and compare the two files afterwards. With the old file in place, everything in it is skipped.

The script knows Hono, the Agents SDK and Crush. OpenCode's list came from two scripts of its own that go by the same steps, `build_key.py` and `try_key.py`. They are at the end of [issue 6](https://github.com/Heretek-AI/Ripper-Harness/issues/6).

The lists are not in this repository, and nobody who works on Ripper's reviewers should make or open them. To make one, set `SUITE` to a directory with a bare clone in `git/<project>` and the dependencies of the old version in place (`venv-agents`, `hono-base/node_modules`, or `gopath`), then run `python3 trials/batch/later-fixes.py hono 2 300` from the root of this repository. The numbers are workers and seconds. It continues where it stopped.
