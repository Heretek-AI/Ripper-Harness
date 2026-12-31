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

2. **Update bare upstream clones** under `$SUITE/git/{opencode,hono,openai-agents-python,crush}` and freeze a clean pre-cutoff checkout of each at `git rev-list -1 --before="$CUTOFF" HEAD` under `$SUITE/checkouts/<project>` (strip all git remotes and history after `baseSha`).

3. **Build flake-free keys (two passes required):**
   ```sh
   python3 trials/suite/build-keys.py hono     --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 600
   python3 trials/suite/build-keys.py agents   --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 900
   python3 trials/suite/build-keys.py crush    --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 900
   python3 trials/suite/build-keys.py opencode --suite "$SUITE" --cutoff "$CUTOFF" --passes 2 --workers 2 --seconds 900 --write-manifest
   ```
   Any commit whose `cured` failure set differs between pass 1 and pass 2 is dropped automatically.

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

5. **Record every sealed run** in issue #10 (`$SUITE/sealed-runs.log` is appended automatically by `trials/suite/run.ts`).
