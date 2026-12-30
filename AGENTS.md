# Working on Ripper

Read [docs/DESIGN.md](docs/DESIGN.md) first. The one rule that is not negotiable: distrust lives in the code around the model, never in its instructions. If a prompt has to say "be careful" for something to work, the something belongs in `src/core` or `src/flow`.

- `src/core` knows no models. `src/seats` runs one model with its tools. `src/flow` puts them together. `src/ui` only draws events.
- Only the harness may mark anything as proven. No tool lets a model do it, and no tool writes a decree.
- Commands written by a model run on a `Bench`, never in the real tree. Code outside the sandbox never follows a link or asks git about a bench.
- Text from a model or a repository goes to the terminal through `line` or `tame`.
- `bun run check` runs the type checker, the linter and the tests.
- Before you add a test, run `bun src/cli.ts tests test`. A test that is not load-bearing does not get in. Prefer a new row in `test/cheats.test.ts` to a new file.
- Comments say why, for a reader who has never seen an earlier version.
