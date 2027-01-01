<p align="center">
  <img src="docs/media/forge.png" alt="The Ripper terminal UI: the Heretek sigil beside the word RIPPER in freshly forged steel" width="820">
</p>

<h1 align="center">Ripper</h1>

<p align="center"><b>An adversarial coding harness. It believes no document, no test and no previous agent.</b></p>

Coding agents take the last agent's word for things. A comment says "verified", a handoff says "all tests green", and the next session reviews the story instead of the code. Telling the model to be sceptical does not fix that, because the story is still in front of it.

Ripper does not ask the model to be sceptical. It removes the story, plants defects to see whether the reader is awake, and counts nothing as true until a command it ran itself has shown it.

```sh
git clone https://github.com/Heretek-AI/Ripper-Harness
cd Ripper-Harness
bun install
bun link          # puts `ripper` on your PATH
ripper demo       # needs no model and no key
```

You need [Bun](https://bun.sh) 1.3 or later, git, and [bubblewrap](https://github.com/containers/bubblewrap) (`apt install bubblewrap`).

![An audit of the demo project, from the first command to the verdict](docs/media/audit.webp)

The demo is a small project whose README, comments, tests and handoff note all say it is finished. A script plays the models in it, so what you see is the harness at work and not a claim about any model.

## What it does differently

**Readers are blind.** Auditors get a copy of the repository with every comment blanked, and with the tests, documents and git history gone. Line numbers do not move. They cannot be anchored by something they never see.

**Readers are graded.** Each reader's copy has a few defects planted in it, different ones for each reader. "Nothing found" from a reader who missed the planted ones is thrown away, and a fresh reader is sent.

**Accusations are tried.** A finding needs a repro and a cure. The harness runs the repro again and again, on untouched code and with only the cure applied. It has to say `BUG` every time on the first and `FIXED` every time on the second. Repros that print the verdict without looking, search the source text, or flip a coin are refused by that alone.

**Then the story gets its day in court.** What the comments, tests and documents said is brought back as a list of statements to disprove. A comment that contradicts the code is either a bug or a lie, and both are worth knowing.

**Missing checks are hunted by name.** Code gathers what the project promises — from its documents, agent instructions and test names — and a clerk picks the sentences that code could break. What the project orders its agents to do is all tried, without a clerk: an order that nothing enforces is the kind that gets broken. Another seat (`oathbreaker`) tries to break each on blinded code. A fourth (`gatekeeper`) stands at every entry point — tools, commands, routes and hooks — sees what sibling entry points check that this one does not, and asks who is let through.

**Memory rusts.** Nothing passes between sessions as prose. Ripper keeps questions, and the commands that answer them. When a file an answer depends on changes, the answer is withheld until the command has been run again.

**Tests have to earn their place.** `ripper tests` plants defects in the code a test names and tells you which tests never notice. An agent building something here may add one test at most, and only if it fails on the old code and notices a planted defect.

![The verdict: four defects proven, one disputed, and how many planted defects the readers noticed](docs/media/guilty.png)

## Setting up a model

Put this in `~/.config/ripper/config.json`, with a model you have access to:

```json
{
  "model": "opencode/<model>",
  "seats": { "arbiter": "anthropic/claude-opus-5-6" }
}
```

`opencode`, `anthropic`, `openai`, `openrouter`, `deepseek`, `ollama` and `lmstudio` are known by name, and keys come from the environment (`OPENCODE_API_KEY`, `ANTHROPIC_API_KEY` and so on). Any other OpenAI-compatible endpoint can be added:

```json
{
  "model": "forge/my-model",
  "providers": { "forge": { "api": "openai", "url": "http://10.0.0.5:8000/v1", "key": "FORGE_KEY" } }
}
```

`seats` is optional. An arbiter from another vendor shares fewer blind spots with the readers. The seats are `hunter`, `confronter`, `oathbreaker`, `gatekeeper`, `prosecutor`, `arbiter`, `clerk`, `inquisitor`, `smith` and `oracle`.

Then run `ripper doctor --call`. It says what is missing.

## Commands

| | |
|---|---|
| `ripper` | Open the terminal UI. Type a question, or `/` for a command |
| `ripper audit [paths] [--lots N]` | Hunt blind, prove by running, and grade the readers. `--lots` reads only the riskiest parts |
| `ripper claims --pr N` | Test what a pull request says about itself, before and after its change. Also takes `--range a..b`, and `--file note.md` together with either one for a handoff |
| `ripper tests [paths]` | Find out which tests can fail at all |
| `ripper docs` | Check documents against the repository. Uses no model |
| `ripper ask "question"` | Ask about the code. Every statement in the answer shows what backs it |
| `ripper fix <id>` | Repair a proven defect in a copy, and hand over the patch |
| `ripper build "task"` | Write the checks first, then the code, then audit the result blind |
| `ripper apply <id>` | Put a patch from `fix` or `build` into your tree |
| `ripper ledger [--reforge]` | Show what is still known, or put every rusted answer to the code again |
| `ripper decree "text"` | State something no agent may question. Only you can write one |
| `ripper doctor [--call]` | Say what is missing |

Exit codes suit CI: `0` nothing speaks against it, `1` something was shown to be wrong, `2` the run is no evidence either way, `3` it could not start. `--json` prints the result as JSON.

An audit has three verdicts. `guilty` means something was proven. `clean` means nothing was, *and* the readers found at least half of both changed lines and removed checks, *and* every part was read by somebody who found some of it, *and* its comments, promises and doors were all settled. Everything else is `blind`, which is not a pass.

## Settings

Your own file is `~/.config/ripper/config.json`. A repository can carry `.ripper/config.json` with the same fields, except `providers`, `spend` and `prices`: a project you clone cannot send your key to somebody's server, or lift your limit. It cannot have itself looked at less closely either: `salt`, `orders`, `promises`, `doors` and `place` only count when they are higher than yours, `lot` when it is lower, and `forewarn` and `reserve` never.

| Field | Default | |
|---|---|---|
| `tokens` | `4000000` | Hard limit for one run |
| `spend` | unset | Hard limit in dollars for one run (needs `prices`) |
| `reserve` | `0.15` | Share of the limit that the proofs leave for second opinions |
| `parallel` | `4` | Agents at once |
| `lot` | `900` | Lines of code per reader. Smaller suits smaller models |
| `salt` | `2` | Defects planted per reader |
| `forewarn` | `true` | Tell readers that defects were planted |
| `orders` | `400` | Orders from agent instructions tried in one audit, strictest first |
| `promises` | `120` | Promises tried besides, picked by a clerk from documents and test names, gravest first |
| `doors` | `60` | Entry points tried in one audit, odd ones out first |
| `place` | `4` | Proven defects in the same lines before remaining charges there are set aside |
| `test` | found by itself | Command that runs one test file, with `{file}` in it |
| `effort` | the model's own | Reasoning effort |
| `calm` | `false` | No motion. `--calm` and `NO_MOTION` do the same |

Memory is in `.ripper/ledger.jsonl`. You can commit it. On another machine the questions are kept and the answers are not, until that machine has run the commands itself.

## What it cannot do

- **It misses defects that a plain prompt finds.** In [the first trial with a real model](https://github.com/Heretek-AI/Ripper-Harness/blob/main/trials/teamwork-fa59b71/README.md#results-of-2026-12-30), it showed 94 defects by running the code, but only 2 of the 16 known ones. The same model with a long prompt found about 10. Ripper is weak at checks that are missing altogether, such as who may call a tool.
- **A proof shows that behaviour changes, not that it was wrong.** The seats that accuse also write the repro and the cure. The arbiter gives a second opinion, and `disputed` means the last word is yours.
- **An audit is not cheap.** Two readers go over every lot, and more follow if they miss what was planted. Try `--lots 3` first, and set `tokens`.
- **The sandbox is Linux only.** Commands written by a model run in bubblewrap, without network, your home directory, or the original repository. Elsewhere you have to pass `--no-sandbox`, and then they run as you.
- **Some languages are read more finely than others.** See [the design](docs/DESIGN.md#limits).

## Why it is built this way

[docs/DESIGN.md](docs/DESIGN.md) has the reasoning, the research behind it, and what was taken from IUMBTEMS, the deep-research and teamwork plugins, OpenCode and Reasonix.

The look is Blood & Steel, from [Heretek's ProxmoxVE](https://heretek-ai.github.io/ProxmoxVE/). Steel that has just been proven is bright. Leave it and it rusts.

MIT licensed.
