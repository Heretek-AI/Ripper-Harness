# Trial: opencode-teamwork-v2 at fa59b71

Can Ripper find real defects with a real model? This directory holds the answer key, which was committed before any model was run. Only what comes after that commit may be called a result.

**The answer so far: yes, but not the ones that mattered most.** Ripper showed 94 separate defects by running the code, and 2 of the 16 known ones were among them. A plain prompt with the same model filed 166 findings, and about 10 of the 16 were among those.

The code is [opencode-teamwork-v2 at `fa59b71`](https://github.com/Heretek-AI/opencode-teamwork-v2/tree/fa59b7148a73cc10bbf2bd7967d891ab75b3513c). Epic 1385 recorded 2,099 passing tests on it, and its `/teamwork` command did not work on a real server.

## The key

[`key.ts`](key.ts) lists 16 defects from two sources:

- 13 were found and repaired in [pull request 1431](https://github.com/Heretek-AI/opencode-teamwork-v2/pull/1431).
- 4 were found by the audit of 2026-12-29 ([epic 1385](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1385)). One of them is also among the 13. The other three are still open after PR 1431.

What the pull request and the issues say was not taken on trust. Each entry has a check that runs the code. All 16 say `bug` at `fa59b71`. 14 of them pass Ripper's own proof there: the check changes its answer when nothing but the faulty lines is replaced. The other two cannot be cured in one place, so Ripper cannot prove them today. On the commit that merged PR 1431, the 13 are gone and the three are not.

Two of the 13 are marked `outside`. The code alone does not say that they are wrong: one has to know how the OpenCode server behaves.

```sh
bun trials/teamwork-fa59b71/prove.ts <clone of opencode-teamwork-v2>
```

Left out, because nothing in the code contradicts them:

- Differences from Antigravity's documents: which gates a route needs, the iterative route, the words that select a route, a victory audit for General runs.
- Token budgets that leave out cached input ([#1406](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1406)). The code says that this is on purpose.
- The control queue that trusts every process of the same user ([#1394](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1394)). It is a decision about who is trusted.
- Features that PR 1431 added: the terminal screens, `/swarm`, reports and wake-ups.

One claim did not survive its check: the Orchestrator's own `teamwork_spawn` was not refused at `fa59b71`, so there is no entry for it.

## The score

```sh
bun trials/teamwork-fa59b71/score.ts <clone> <report.json>
```

No wording is compared. A finding is a known defect when its cure turns the key's check around, or when the key's cure turns the finding's repro around. Findings that are not in the key are listed for a person to judge. The key is certainly not complete.

## What there is to beat

The audit in epic 1385 read the same source files (`d74998f` differs only in CI files). It filed 35 findings, and its own second wave refuted 11. It had 1 of the 13 defects that PR 1431 repaired: `sessions-scanned-once`.

It is not an exact counterpart. Several agents ran it, with the documents, the tests and an Antigravity binary at hand, and much of it was about differences from Antigravity. The key also contains its own finds, so only the count out of 13 is a fair comparison. The run of the prompt in [#1280](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1280) that is on record ([epic 1285](https://github.com/Heretek-AI/opencode-teamwork-v2/issues/1285)) read `5e5a7fc`, which had no `/teamwork` yet, so it cannot be scored here.

## Results of 2026-12-30

The model is "factory", an OmniRoute route to `opencode-go/muse-ember-1.1`. Both arms used it, on the same commit.

| | Ripper | The prompt of #1280 |
|---|---|---|
| Read | the plugin, one file of 23,000 lines, without comments, documents and tests | the whole repository, with all of them |
| Agents | 61 readers, 28 confronters, a prosecutor for each new charge, 94 arbiters | 24 on their own, 60 turns each, then 50 to check a sample |
| Reported | 156 charges | 166 findings, duplicates included |
| What became of them | 94 shown by running the code, 31 duplicates, 17 wrong, 14 not settled | of a random 50, a second agent upheld 45 and refuted 5 |
| **Known defects found, of 16** | **2**, one of them only half | **10**, four of them only in part |
| The 13 that pull request 1431 repaired | 2 | 7, three of them only in part |
| Tokens counted, list price | 35.9 million, $2.85 | 21.4 million, $1.02 |

Of the 94, the arbiter called 10 intended or out of reach. The other 84 count as proven, and the verdict was guilty. On main at `1620ade`, 92 of the 94 repros still print the same.

Ripper found `sessions-scanned-once` and `busy-taken-for-idle`. The second is half a find: the place and the cause are right, but the repro shows a session that really is idle. The prompt found, clearly, `gate-by-anyone`, `approval-by-an-agent`, `approval-of-something-else`, `workers-that-hire`, `shell-without-limits` and `owned-link-leads-out`, and in part `gate-of-another-milestone`, `sessions-scanned-once`, `another-model` and `command-fails-in-silence`. Nobody found `gate-without-a-run`, `lost-in-the-workspace`, `shared-scratch`, `prompted-where-nothing-runs` or `interview-out-of-sight`.

### What the 84 are worth

A random 12 were checked by hand:

- 1 is wrong. It says that a nearer configuration file should not reset `subagent_depth`. OpenCode itself does exactly that, and a test in the project says so. A blind reader cannot know it, and the arbiter did not either.
- 5 matter to somebody who uses the software.
- 6 are true, but need input that OpenCode or a person would hardly produce.

29 of the 84 are ways around the guard that keeps the verifier from changing files by shell. The commands were tried in a real shell for 7 of them, and they do write. But `agents/verifier.md` says that the guard is not airtight, and `node -e` walks through it. The arbiter called 18 of the 29 severe because it had not seen that sentence.

### Why Ripper missed what the prompt found

Most of the missed defects are checks that are not there: nobody asks who approves, who records a gate, or which milestone a verdict is for. Ripper's two readers look at input and at consistency. In what the readers of those lots wrote down, the question of who may call a tool does not come up. The prompt has a team for it, and the documents that say who should.

### How far to trust these numbers

- One run each. A second run would find other things.
- The scope was chosen because the whole key lies in that file. Ripper has read 28 of the 55 lots in `src`.
- Ripper was changed after a smoke test on 3 lots and after 18 of 56 readings of a first full run. Those showed how the model spends its turns, and the changes were about that: turn limits, a seat of its own for proving, waiting for a busy router. The key did not change, and nothing was tuned to it. The numbers above are from the run after that, which reused the answers that had already been given where the question was the same.
- Ripper's score is counted by `score.ts`. The prompt's findings have no cures, so they were matched to the key by hand, by the author of the key.
- The prompt was run as 24 agents that each start fresh. In a single conversation with a coordinator, which is how it was used before, it found far less, according to the person who ran it. That has not been measured here.
- The readers caught 85 of 122 planted defects. That is no forecast for real ones: 70% of the planted, 2 of the 16.

### What the trial changed in Ripper

- Files longer than a lot are shared out, instead of going to one reader.
- Readers only read and charge. A prosecutor proves or drops each charge.
- Every seat knows how many turns it has. Readers get 60 instead of 40, since 24 of 61 ran out.
- A confronter can say that a statement holds. Before, some said "wrong" for lack of another button.
- A router that is full is asked again later, and requests of one conversation carry the same `x-session-id`.
- A runaway repro is killed before Ripper is. One had taken 13 GB.
- Duplicates are compared several at a time. One pair after another took 35 minutes.
- A charge is only called a duplicate before its trial if its cure is the same change. In this run, 16 of the 31 duplicates were set aside untried because their cure also satisfied an earlier repro, and some of those may have been defects of their own.

```sh
bun trials/teamwork-fa59b71/prompt.ts <clone> <issue.md> <out.json> [sample]
bun trials/teamwork-fa59b71/still.ts <clone> <report.json> [commit]
```
