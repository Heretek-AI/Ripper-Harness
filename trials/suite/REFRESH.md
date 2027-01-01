# Refreshing the Evaluation Suite for a New Model

Every new model moves the training cutoff forward, which ages any public bug suite. Run this procedure whenever Ripper switches to a newer model release.

## Information Barrier (Non-Negotiable)

- **Key builders do not edit `src/`.** Run `build-keys.py` and sealed `guards.ts` in an isolated session or machine separate from whoever tunes Ripper's reviewers or prompts.
- **No hidden bugs in git.** Every key, fix patch, manifest, and memory-guard record stays under `$SUITE` outside this repository.
- **Split strictly by canonical upstream project, never by bug or revision:**
  - **Open (Tuning):** `opencode-teamwork-v2` (all revisions, including `fa59b71`), `hono`, `agents`
  - **Sealed (Held-Out):** `opencode`, `crush`
- **Never send unseen code or hidden bugs to providers that train on inputs** (such as `iceman-contributor-free` or `beam-contributor`).

## Step-by-Step Monthly / New-Model Refresh

1. **Set the safe cutoff date** to the target model's public release date (if the training cutoff is unpublished, use the release date itself):
   ```sh
   export SUITE=/path/to/private-suite
   export CUTOFF=2027-01-15T00:00:00Z
   ```

2. **Update the bare clones** under `$SUITE/git/{opencode,hono,openai-agents-python,crush}` and freeze a checkout of the commit to audit. `freeze.sh` fetches that one commit, so nothing later can be found in it, and installs the dependencies inside, because auditors have no network:
   ```sh
   git -C "$SUITE/git/hono" config uploadpack.allowAnySHA1InWant true    # once for every clone
   F=trials/suite/freeze.sh; C="$SUITE/checkouts"
   $F "$SUITE/git/hono"     "$SHA" "$C/hono"     'bun install --ignore-scripts'
   $F "$SUITE/git/opencode" "$SHA" "$C/opencode" 'bun install --ignore-scripts --filter @opencode/core'
   $F "$SUITE/git/crush"    "$SHA" "$C/crush"    'go mod vendor'
   $F "$SUITE/git/openai-agents-python" "$SHA" "$C/agents" "cp -a $SUITE/venv-agents .venv"
   ```
   The `.pth` file of the editable install in the copied `.venv` has to say `../../../../src`, or the tests load the code of another checkout. Run one test of every project in a bench before paying for an audit.

3. **Build flake-free keys (two passes required):**
   ```sh
   python3 trials/suite/build-keys.py hono     --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 600
   python3 trials/suite/build-keys.py agents   --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 900
   python3 trials/suite/build-keys.py crush    --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 900
   python3 trials/suite/build-keys.py opencode --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 900 --write-manifest
   ```
   Any commit whose `cured` failure set differs between pass 1 and pass 2 is dropped automatically. The scopes are chosen by rule: the folders with the most known bugs for their size, none under 1,000 lines, up to 8,000 lines (`small`) or 25,000 (`full`). A key that finds no bug at all means that the test runner is broken, not the project: look at the reasons in `$SUITE/pass-1-<project>.json`.

4. **Run contamination guards (#12):**
   ```sh
   # Guards 1 & 4 (free): commit timestamps strictly post-cutoff + bwrap/git isolation
   bun trials/suite/guards.ts --manifest "$SUITE/manifest.json" --half open --guard date,isolation --release-date "$CUTOFF"

   # Guard 2 (cheap): ask the target model without source code which bugs it knows
   bun trials/suite/guards.ts --manifest "$SUITE/manifest.json" --half open --guard recall --model "$MODEL" --release-date "$CUTOFF"

   # Guard 3 (sample): build semantics-preserving disguised copies to test memory reliance
   bun trials/suite/guards.ts --manifest "$SUITE/manifest.json" --half open --guard disguise
   ```
   Quarantine any bug flagged by Guard 2 before claiming benchmark numbers.

5. **Build the intent cases (#13).** Verify a key first, then plant it. The checkout holds `INTENT.md` and every planted break in a single commit:
   ```sh
   bun trials/suite/intent-harness.ts --verify "$SUITE/intent-keys/<case>.json" --repo <clean clone>
   bun trials/suite/plant.ts --key "$SUITE/intent-keys/<case>.json" --repo <clean clone> --intent "$SUITE/intent/<case>.md" --scope src
   python3 trials/suite/build-keys.py --suite "$SUITE" --write-manifest
   ```

6. **Run and grade.** One command, and the same command again goes on where it stopped or only grades what is there:
   ```sh
   bun trials/suite/run.ts --manifest "$SUITE/manifest.json" --half open --size small --runs 3 --cap 6 --out "$SUITE/runs/<name>"
   bun trials/suite/run.ts --manifest "$SUITE/manifest.json" --half open --kind intent --runs 3 --cap 6 --out "$SUITE/runs/<name>"
   ```
   Compare setups by the columns of the judges, since they read everybody alike. The columns of the real fix exist only for setups that bring repros. A run in which the model answered nothing stops the command instead of counting as zero.

7. **Record every sealed run** in issue #10 (`$SUITE/sealed-runs.log` is appended automatically by `trials/suite/run.ts`).
