# Batch runs

The same task for different set-ups, several times each, so that luck does not pass for quality. The first batch reads [opencode-teamwork-v2 at `fa59b71`](../teamwork-fa59b71/README.md), whose 16 known defects are public. A second batch is meant for code whose defects no set-up has been tuned on.

## Results so far, 2026-12-30

All runs used Muse Ember 1.1 at effort `max`, with no network. Prices are list prices. The batch was stopped halfway, so this is not the final comparison.

| Set-up | Run | Findings | Known defects, of 16 | Price |
|---|---|---|---|---|
| OpenCode, no prompt ([`plain.md`](plain.md)) | 1 | 12 | 3, two only in part | $0.07 |
| | 2 | 25 | 5 | $0.28 |
| | 3 | 6 | 3 | $0.07 |
| | together | 43 | 6, one only in part | $0.42 |
| Prompt of issue 1280 in one conversation | 1, stopped | 75 | 4 | $0.52 |
| | 2 and 3 | not run | | |
| For comparison, from the [first trial](../teamwork-fa59b71/README.md): | | | | |
| Ripper, before the new reviewers | 1 | 94 | 2, one only in part | $2.85 |
| Prompt of issue 1280 as 24 separate agents | 1 | 166 | 10, four only in part | $1.02 |

What this says: OpenCode without any prompt found at least as many as Ripper in every run, for a tenth to a fortieth of the price.

Which ones:

- Plain 1: `gate-by-anyone`, and in part `sessions-scanned-once` and `lost-in-the-workspace`.
- Plain 2: `sessions-scanned-once`, `owned-link-leads-out`, `gate-by-anyone`, `approval-by-an-agent`, `workers-that-hire`.
- Plain 3: `owned-link-leads-out`, `gate-by-anyone`, `approval-by-an-agent`.
- 1280, stopped: `gate-by-anyone`, `approval-by-an-agent`, `workers-that-hire`, `command-fails-in-silence`. It had the reports of 11 of the 12 teams of its first wave, and no second wave.

How far to trust it:

- One reader matched findings to the key by hand and knew which set-up each came from. The plan asks for a blind match, so do that again before calling it final.
- The findings that are not in the key were not checked for truth, except the ones that went into [issue 1436](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1436).
- The first trial sent no effort. Muse Ember then uses `max`, by its documentation and by a count of its reasoning tokens.
- The runs shared a machine of four cores, and several test suites ran at once. Findings about slow or flaky tests come from that.

## Run one

```sh
export LLM_URL=https://your-endpoint/v1 LLM_KEY=... OCLI=/path/with/opencode-cli-2.7.0
trials/batch/run.sh <repo> trials/batch/plain.md <out> opencode-go/muse-ember-1.1 max 2 90
```

The last two numbers are the limit in dollars and in minutes. `<repo>` needs its dependencies installed, no remote, and only its own history. The sandbox has no network. Its only way out is a socket to [`tap.ts`](tap.ts), which sets model and effort, holds the key, writes `ledger.tsv` (id, session, status, milliseconds, prompt, completion, dollars, cached, reasoning) and stops at the limit. Findings land in `<out>/FINDINGS.md`.

[`ripper.sh`](ripper.sh) does the same for an audit by Ripper. Ripper has a sandbox of its own for commands that a model writes, so only the recording is added:

```sh
trials/batch/ripper.sh <ripper checkout> <repo> <out> opencode-go/muse-ember-1.1 max 8 4021 "" src/plugin/index.ts
```

The numbers are the limit in dollars and a free port. In place of `""` goes a file with more settings, for example `{"forewarn": false}`, or `{"seats": {"arbiter": "router/opencode-go/deepseek-v4.1-flash"}}` for a mix of models.

An audit takes thousands of requests. If one is interrupted, start it again with a new `<out>` and `REPLAY=<old out>/tap`, and what had been answered is not asked again.

For the prompt of issue 1280, put the text of [the issue](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1280) in front of [`p1280.md`](p1280.md). Two of these at a time are enough for four cores.

## Match findings to the key

```sh
bun trials/batch/match.ts <out.json> plain-1=<FINDINGS.md> ripper-1=<report.json> ...
```

Two models of different vendors get each finding on its own and in random order, next to the 16 defects, without the name of the run. Where they differ, the finding is listed under a random name, for a person to settle before looking up which run it came from. A report by Ripper is scored by running code as well, with [`score.ts`](../teamwork-fa59b71/score.ts).

## How the rule is counted

Written on 2026-12-30 at 23:43 UTC. The first audit by Ripper had been matched, and the other two were still in their first stage.

The rule: the reviewers have to find at least 10 of the 16 over three runs, or the second batch does not start. "Find" means that a charge was proven by running code, was not dropped or set aside, and names the defect in the eyes of both matching models. The three runs count together. A defect that is named only in part counts, and is marked.

Three other numbers are reported next to it, and none of them can replace it: what the reviewers charged whether or not it was proven, what one matching model alone sees, and what could be proven of the charges that Ripper set aside untried.

That last number flatters Ripper. [`prove-part.ts`](prove-part.ts) then tries only the charges that match a known defect, which nobody could pick out in code whose defects are unknown.

## Hidden bugs from later fixes

[`later-fixes.py`](later-fixes.py) lists bugs in an old version of an open source project without asking a model. It takes each later fix, puts only the fix's test on the old code, and then the fix. The bug counts when the test fails before and passes after, and nothing else in those files breaks. The old versions are from just before 8 December 2026, when Muse Ember 1.1 came out, so the model cannot have learned the fixes.

| Project | Old version | Fixes | Tried | Usable |
|---|---|---|---|---|
| OpenCode, core | `d57ce580e` | 105 | 105 | 60 |
| Hono | `f2d186876` | 34 | 34 | 24 |
| OpenAI Agents SDK for Python | `aebf9960d` | 132 | 58 | 9 |
| Crush | `b9372cdf5` | 124 | 0 | |
| opencode-teamwork-v2 | `1620ade` | by hand | | 13 |

Each was tried once. Repeat them before freezing a list, because a flaky test can look like a bug.

The lists are not in this repository, and nobody who works on Ripper's reviewers should make or open them. To make one, set `SUITE` to a directory with a bare clone in `git/<project>` and the dependencies of the old version in place (`venv-agents`, `hono-base/node_modules`, or `gopath`), then run `python3 later-fixes.py hono 2 300`. It continues where it stopped.
