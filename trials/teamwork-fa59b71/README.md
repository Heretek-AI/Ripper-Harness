# Trial: opencode-teamwork-v2 at fa59b71

Can Ripper find real defects with a real model? This directory holds the answer key, which was committed before any model was run. Only what comes after that commit may be called a result.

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
