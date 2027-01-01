#!/usr/bin/env python3
"""Unified post-cutoff bug-key builder and project-level splitter (#11).

Rebuilds hidden bug lists mechanically without a language model:
1. Finds commits strictly after `--cutoff` whose messages name a fix and touch 1-3 source files + tests.
2. Runs `--passes` (default 2) independent evaluations in fresh detached worktrees inside bubblewrap,
   mounting ONLY the active worker's checkout and temporary home as writable.
3. Keeps ONLY commits where every pass reports KEY with the exact same cured test set (zero flakes),
   binding pass caches to `(project, base, cutoff, config)`.
4. Exports source-only fix patches computed directly against `baseSha` (verified with plain `git apply --check`
   without `--3way`) into `$SUITE/keys/<project>/`.
5. Assigns every upstream project canonically to either open or sealed (never splitting one project's revisions
   across both halves) and writes `$SUITE/manifest.json`.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess as sp
import threading
import time

OPENCODE_CORE_PREFIX = "packages/core/"
BUN_FAIL_RE = re.compile(r"^\(fail\) (.*)$", re.M)

# Canonical upstream project names so different revisions of one repository never split across halves.
CANONICAL_PROJECTS: dict[str, str] = {
    "teamwork-fa59b71": "opencode-teamwork-v2",
    "teamwork-1620ade": "opencode-teamwork-v2",
    "opencode-teamwork-v2": "opencode-teamwork-v2",
}
DEFAULT_OPEN_PROJECTS = ["opencode-teamwork-v2", "hono", "agents"]
DEFAULT_SEALED_PROJECTS = ["opencode", "crush"]


def _load_later_fixes():
    """Reuses the single source of truth for per-project test runners from trials/batch/later-fixes.py."""
    src = Path(__file__).resolve().parent.parent / "batch" / "later-fixes.py"
    spec = importlib.util.spec_from_file_location("ripper_later_fixes", src)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


LF = _load_later_fixes()


def canonical_project(name: str) -> str:
    return CANONICAL_PROJECTS.get(name, name)


def find_bun() -> str:
    found = shutil.which("bun")
    return os.path.abspath(found) if found else "bun"


def strip_bun_duration(text: str) -> str:
    return LF.strip_duration(re.sub(r" \[[\d.]+m?s\]$", "", text))


def all_project_configs(suite: Path) -> dict[str, dict]:
    configs = LF.build_configs(suite)
    configs["opencode"] = {
        "id": "opencode",
        "git": "opencode",
        "prefix_filter": lambda s: s.startswith("fix(core)"),
        "src": lambda f: f.startswith(f"{OPENCODE_CORE_PREFIX}src/")
        and LF.TS_SRC_RE.search(f) is not None
        and LF.TEST_MARKER not in f,
        "test": lambda f: f.startswith(OPENCODE_CORE_PREFIX) and (LF.TEST_MARKER in f or "/test/" in f),
        "run": lambda f: f.startswith(OPENCODE_CORE_PREFIX) and f.endswith((".test.ts", ".test.tsx")),
        "cwd_rel": OPENCODE_CORE_PREFIX.rstrip("/"),
        "cmd": lambda fs: [find_bun(), "test", "--timeout", "20000", *["./" + f[len(OPENCODE_CORE_PREFIX) :] for f in fs]],
        "env": {"OPENCODE_TEST_HOME": "{home}"},
        "fails": lambda o: [strip_bun_duration(m) for m in BUN_FAIL_RE.findall(o)],
        # A test may well print a SyntaxError of its own. This is what Bun says when a file did not load.
        "broken": lambda o: "error: Cannot find module" in o or "Unhandled error between tests" in o,
        # Packages have node_modules of their own and link to each other, so every worktree needs its own install.
        "install": [find_bun(), "install", "--ignore-scripts", "--filter", "@opencode/core"],
    }
    configs["hono"]["ro_deps"] = [suite / "hono-base" / "node_modules"]
    configs["hono"]["scratch"] = [suite / "hono-base" / "node_modules" / ".vite-temp"]
    configs["hono"]["node_modules_src"] = suite / "hono-base" / "node_modules"
    configs["agents"]["ro_deps"] = [suite / "venv-agents"]
    configs["crush"]["ro_deps"] = [suite / "gopath"]
    return configs


def _matches_candidate(row: dict, cfg: dict, cutoff_dt: dt.datetime) -> dict | None:
    commit_dt = dt.datetime.fromisoformat(row["d"].replace("Z", "+00:00"))
    if commit_dt <= cutoff_dt:
        return None
    subject = row["s"]
    matches_msg = cfg["prefix_filter"](subject) if "prefix_filter" in cfg else bool(
        LF.FIX_PREFIX_RE.search(subject) or LF.FIX_WORD_RE.search(subject)
    )
    if not matches_msg:
        return None
    src = [f for f in row["f"] if cfg["src"](f[-1])]
    tst = [f[-1] for f in row["f"] if cfg["test"](f[-1])]
    if 1 <= len(src) <= 3 and any(cfg["run"](x) for x in tst) and all(f[0] == "M" for f in src):
        return {"h": row["h"], "d": row["d"], "s": subject, "src": [f[-1] for f in src], "tst": tst}
    return None


def collect_candidates(repo: Path, base: str, cfg: dict, cutoff_iso: str) -> tuple[int, list[dict]]:
    log_out = LF.git_run(
        repo, "log", "--no-merges", "--format=@%H\t%cI\t%s", "--name-status", f"{base}..HEAD"
    ).stdout.decode()
    cutoff_dt = dt.datetime.fromisoformat(cutoff_iso.replace("Z", "+00:00"))
    rows: list[dict] = []
    cur: dict | None = None
    for line in log_out.splitlines():
        if line.startswith("@"):
            h, cdate, s = line[1:].split("\t", 2)
            cur = {"h": h, "d": cdate, "s": s, "f": []}
            rows.append(cur)
        elif line and cur is not None:
            cur["f"].append(line.split("\t"))

    candidates = [c for row in rows if (c := _matches_candidate(row, cfg, cutoff_dt)) is not None]
    return len(rows), candidates


def run_isolated_tests(suite: Path, wt: Path, files: list[str], worker_id: int, cfg: dict) -> dict | None:
    """Runs upstream tests inside bubblewrap exposing ONLY this worker's worktree and temp home as writable.

    Keys, pass caches, patches, and sibling workers under $SUITE are masked behind tmpfs so untrusted
    upstream test code can never tamper with evaluation artifacts.
    """
    home = suite / f"home-{cfg['id']}{worker_id}"
    gocache = suite / f"gocache-{cfg['id']}{worker_id}"
    shutil.rmtree(home, ignore_errors=True)
    (home / "tmp").mkdir(parents=True, exist_ok=True)
    gocache.mkdir(parents=True, exist_ok=True)
    fs = [f for f in files if cfg["run"](f) and (wt / f).exists()]
    if not fs:
        return None
    env = {
        "HOME": str(home),
        "TMPDIR": str(home / "tmp"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_STATE_HOME": str(home / ".local" / "state"),
        "PATH": f"{os.environ['PATH']}:{LF.FALLBACK_PATH}" if os.environ.get("PATH") else LF.FALLBACK_PATH,
        "CI": "1",
        "NO_COLOR": "1",
        **{k: v.format(home=str(home)) for k, v in cfg["env"].items()},
    }
    if cfg["id"] == "crush":
        env["GOCACHE"] = str(gocache)
    chdir = wt / cfg["cwd_rel"] if "cwd_rel" in cfg else wt

    jail = [
        "nice",
        "-n",
        "15",
        "bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--clearenv",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/mnt",
        "--tmpfs",
        str(suite),
        "--proc",
        "/proc",
        "--dev",
        "/dev",
    ]
    for dep in cfg.get("ro_deps", []):
        if Path(dep).exists():
            jail += ["--ro-bind", str(dep), str(dep)]
    for path in cfg.get("scratch", []):
        path.mkdir(parents=True, exist_ok=True)
        jail += ["--tmpfs", str(path)]
    jail += [
        "--bind",
        str(wt),
        str(wt),
        "--bind",
        str(home),
        str(home),
    ]
    if cfg["id"] == "crush":
        jail += ["--bind", str(gocache), str(gocache)]
    jail += ["--chdir", str(chdir)]
    for k, v in env.items():
        jail += ["--setenv", k, v]

    try:
        proc = sp.run(jail + cfg["cmd"](fs), capture_output=True, text=True, timeout=150)
    except sp.TimeoutExpired:
        return None
    output = proc.stdout + proc.stderr
    return {
        "code": proc.returncode,
        "broken": bool(cfg["broken"](output)),
        "cut": "cut" in cfg and cfg["cut"](output),
        "fails": sorted(set(cfg["fails"](output))),
        "tail": output[-400:] if proc.returncode else "",
    }


def evaluate_and_extract(suite: Path, repo: Path, wt: Path, item: dict, worker_id: int, cfg: dict) -> dict:
    """Evaluates one fix commit and captures its source-only patch directly against baseSha."""
    commit = item["h"]
    base = item["base"]
    LF.git_run(wt, "reset", "-q", "--hard", base)
    LF.git_run(wt, "clean", "-fdq", "-e", "node_modules")
    if not LF.apply_patch(repo, wt, commit, item["tst"]):
        return {"why": "test does not apply"}

    before = run_isolated_tests(suite, wt, item["tst"], worker_id, cfg)
    result: dict = {"before": before}
    if before is None:
        return {**result, "why": "timeout"}
    if before["code"] == 0:
        return {**result, "why": "passes on old code"}
    if not LF.apply_patch(repo, wt, commit, item["src"]):
        return {**result, "why": "fix does not apply"}

    # Capture the source-only patch relative to baseSha so sanitized checkouts (no post-base git blobs) can apply it cleanly.
    base_diff = LF.git_run(wt, "diff", "--binary", base, "--", *item["src"]).stdout
    after = run_isolated_tests(suite, wt, item["tst"], worker_id, cfg)
    result["after"] = after
    if after is None:
        return {**result, "why": "timeout"}
    if after["broken"]:
        return {**result, "why": "does not load with the fix"}
    if not LF.finished(after):
        return {**result, "why": "breaks off with the fix"}
    if before["broken"]:
        return {**result, "why": "test needs new code"}

    cured = [f for f in before["fails"] if f not in after["fails"]]
    result["cured"] = cured
    if not (cured and set(after["fails"]) <= set(before["fails"])):
        return {**result, "why": "not cured"}

    # Verify the exported baseSha-relative diff applies cleanly without --3way on a clean checkout.
    LF.git_run(wt, "reset", "-q", "--hard", base)
    LF.git_run(wt, "clean", "-fdq", "-e", "node_modules")
    if not base_diff or LF.git_run(wt, "apply", "--check", "--whitespace=nowarn", inp=base_diff).returncode != 0:
        return {**result, "why": "base patch does not apply cleanly"}
    result["base_diff"] = base_diff.decode("utf-8", errors="surrogateescape")
    result["why"] = "KEY"
    return result


def ensure_worker_tree(suite: Path, repo: Path, base: str, worker_id: int, cfg: dict, lock: threading.Lock) -> Path:
    wt = LF.ensure_worktree(suite, repo, base, worker_id, cfg, lock)
    nm_src = cfg.get("node_modules_src")
    if nm_src and Path(nm_src).exists() and not (wt / "node_modules").exists():
        (wt / "node_modules").symlink_to(nm_src)
    if "install" in cfg and (wt / "node_modules").is_symlink():
        (wt / "node_modules").unlink()
    if "install" in cfg and not (wt / "node_modules").exists():
        with lock:
            sp.run(cfg["install"], cwd=wt, check=True, capture_output=True)
    return wt


# Goes up whenever the same commit could be judged differently, so that verdicts of an older version are not reused.
EVALUATION = 2


def _pass_fingerprint(project: str, base: str, cutoff: str, candidates: list[dict]) -> dict:
    hashes = sorted(c["h"] for c in candidates)
    digest = hashlib.sha256(json.dumps([project, base, cutoff, hashes, EVALUATION]).encode()).hexdigest()[:16]
    return {"project": project, "base": base, "cutoff": cutoff, "digest": digest, "count": len(hashes)}


def _load_valid_cache(out_path: Path, expected_meta: dict) -> dict:
    if not out_path.exists():
        return {}
    raw = json.loads(out_path.read_text(encoding="utf-8"))
    if isinstance(raw, dict) and raw.get("meta") == expected_meta and isinstance(raw.get("results"), dict):
        return raw["results"]
    return {}


def run_pass(
    suite: Path,
    repo: Path,
    base: str,
    cutoff: str,
    candidates: list[dict],
    cfg: dict,
    pass_num: int,
    workers: int,
    budget: float,
) -> dict:
    out_path = suite / f"pass-{pass_num}-{cfg['id']}.json"
    meta = _pass_fingerprint(cfg["id"], base, cutoff, candidates)
    done = _load_valid_cache(out_path, meta)
    started = time.time()
    work_queue: queue.Queue[dict] = queue.Queue()
    for item in candidates:
        if item["h"] not in done:
            work_queue.put({**item, "base": base})
    lock = threading.Lock()

    failures: list[BaseException] = []

    def worker(worker_id: int) -> None:
        try:
            work(worker_id)
        except BaseException as error:  # a thread dies silently, and the key would be exported without its share
            failures.append(error)

    def work(worker_id: int) -> None:
        wt = ensure_worker_tree(suite, repo, base, worker_id, cfg, lock)
        while time.time() - started < budget:
            try:
                item = work_queue.get_nowait()
            except queue.Empty:
                return
            result = evaluate_and_extract(suite, repo, wt, item, worker_id, cfg)
            with lock:
                done[item["h"]] = {**result, "s": item["s"], "d": item["d"], "src": item["src"], "tst": item["tst"]}
                fresh = out_path.with_suffix(".new")
                fresh.write_text(json.dumps({"meta": meta, "results": done}, indent=0), encoding="utf-8")
                os.replace(fresh, out_path)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    if failures:
        raise failures[0]
    print(
        f"[{cfg['id']}] pass {pass_num}: {len(done)}/{len(candidates)}",
        dict(collections.Counter(v["why"] for v in done.values())),
        f"{round(time.time() - started)}s",
        flush=True,
    )
    return done


SOURCE = ("*.ts", "*.tsx", "*.py", "*.go")
TESTLIKE = re.compile(r"(^|/)(tests?|testdata|__tests__)/|[._-]test\.|_test\.go$|(^|/)test_")


def lines_at(repo: Path, commit: str) -> dict[str, int]:
    """Lines of every source file at `commit`, without tests."""
    out = LF.git_run(repo, "grep", "-c", "", commit, "--", *SOURCE).stdout.decode(errors="replace")
    counted = (row.split(":", 1)[1].rsplit(":", 1) for row in out.splitlines())
    return {path: int(count) for path, count in counted if not TESTLIKE.search(path)}


def pick_scopes(entries: list[dict], lines: dict[str, int], small: int = 8_000, full: int = 25_000) -> tuple[list[str], list[str]]:
    """Chooses folders with the most known bugs for their size, up to a number of lines that is affordable to read.

    Only folders of 1,000 lines or more are offered: a smaller one would tell the auditor where the bug is.
    """
    bugs: dict[str, set[str]] = collections.defaultdict(set)
    for entry in entries:
        for path in entry["src"]:
            while path := os.path.dirname(path):
                bugs[path].add(entry["id"])
    size = {folder: sum(n for path, n in lines.items() if path.startswith(f"{folder}/")) for folder in bugs}

    def within(budget: int) -> list[str]:
        chosen: list[str] = []
        left = budget
        for folder in sorted(bugs, key=lambda f: (-len(bugs[f]) / max(size[f], 1), f)):
            inside = [c for c in chosen if c.startswith(f"{folder}/")]
            extra = size[folder] - sum(size[c] for c in inside)
            if size[folder] < 1_000 or extra > left or any(folder.startswith(f"{c}/") for c in chosen):
                continue
            chosen = [c for c in chosen if c not in inside] + [folder]
            left -= extra
        return sorted(chosen)

    return within(small), within(full)


def export_confirmed_key(
    suite: Path,
    project: str,
    base: str,
    candidate_hashes: set[str],
    passes: list[dict],
    lines: dict[str, int],
) -> tuple[Path, list[dict]]:
    """Intersects all passes over the current candidate set so only zero-flake KEY commits enter the key."""
    key_dir = suite / "keys" / project
    patch_dir = key_dir / "patches"
    patch_dir.mkdir(parents=True, exist_ok=True)
    common = set(candidate_hashes)
    for p in passes:
        common &= set(p.keys())

    entries: list[dict] = []
    flaked = 0
    for commit in sorted(common):
        rows = [p[commit] for p in passes]
        if not all(r.get("why") == "KEY" for r in rows):
            if any(r.get("why") == "KEY" for r in rows):
                flaked += 1
            continue
        cured_sets = [sorted(r.get("cured", [])) for r in rows]
        if any(c != cured_sets[0] for c in cured_sets[1:]):
            flaked += 1
            continue
        first = rows[0]
        base_diff = first.get("base_diff")
        if not base_diff:
            continue
        short = commit[:12]
        patch_rel = f"patches/{short}.patch"
        (key_dir / patch_rel).write_bytes(base_diff.encode("utf-8", errors="surrogateescape"))
        entries.append(
            {
                "id": f"{project}-{short}",
                "commit": commit,
                "date": first["d"],
                "title": first["s"],
                "src": first["src"],
                "testFiles": first["tst"],
                "cured": cured_sets[0],
                "fixPatch": patch_rel,
            }
        )

    out_file = key_dir / "key.json"
    out_file.write_text(
        json.dumps({"project": canonical_project(project), "baseSha": base, "bugs": entries}, indent=2),
        encoding="utf-8",
    )
    small, full = pick_scopes(entries, lines)
    (key_dir / "scopes.json").write_text(
        json.dumps(
            {
                "id": project,
                "project": canonical_project(project),
                "baseSha": base,
                "confirmed": len(entries),
                "flaked": flaked,
                "small": small,
                "full": full,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(
        f"[{project}] confirmed {len(entries)} KEYs across {len(passes)} passes (dropped {flaked} flakes); "
        f"small scope ({len(small)} dirs): {small}",
        flush=True,
    )
    return out_file, entries


def write_manifest(suite: Path, cutoff: str, open_projects: list[str], sealed_projects: list[str]) -> Path:
    open_canon = {canonical_project(p) for p in open_projects}
    sealed_canon = {canonical_project(p) for p in sealed_projects}
    overlap = open_canon & sealed_canon
    if overlap:
        raise SystemExit(
            f"Project-level split violated: canonical project(s) {sorted(overlap)} appear in both open and sealed halves."
        )
    cases: list[dict] = []
    keys_root = suite / "keys"
    if keys_root.exists():
        for scopes_path in sorted(keys_root.glob("*/scopes.json")):
            meta = json.loads(scopes_path.read_text(encoding="utf-8"))
            case_id = meta.get("id", scopes_path.parent.name)
            proj = canonical_project(meta.get("project", case_id))
            if meta.get("kind") == "intent":
                half = meta["half"]
            elif proj in open_canon:
                half = "open"
            elif proj in sealed_canon:
                half = "sealed"
            else:
                continue
            cases.append(
                {
                    "id": case_id,
                    "project": proj,
                    "kind": meta.get("kind", "later-fix"),
                    "half": half,
                    "repoPath": f"checkouts/{case_id}",
                    "baseSha": meta["baseSha"],
                    "scope": {"small": meta["small"], "full": meta["full"]},
                    "keyPath": f"keys/{case_id}/key.json",
                }
            )
    manifest = {
        "version": 1,
        "cutoffDate": cutoff,
        "splitPolicy": "by-project",
        "cases": cases,
    }
    path = suite / "manifest.json"
    path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Wrote {path} ({len(cases)} cases, split canonically by project)", flush=True)
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description="Build flake-checked post-cutoff bug keys and project-level split manifests.")
    parser.add_argument("project", nargs="?", choices=["opencode", "hono", "agents", "crush"], help="Project to build keys for.")
    parser.add_argument("--suite", default=os.environ.get("SUITE"), help="Suite directory outside git (defaults to $SUITE).")
    parser.add_argument("--cutoff", default="2026-12-08T12:00:00Z", help="ISO-8601 model release cutoff.")
    parser.add_argument("--base", help="Explicit base SHA (defaults to last commit before --cutoff).")
    parser.add_argument("--passes", type=int, default=2, help="Number of independent passes required to confirm a KEY.")
    parser.add_argument("--workers", type=int, default=2, help="Parallel worker worktrees.")
    parser.add_argument("--seconds", type=float, default=600, help="Per-pass time budget in seconds.")
    parser.add_argument("--write-manifest", action="store_true", help="Write $SUITE/manifest.json from exported keys.")
    parser.add_argument("--open", nargs="*", default=DEFAULT_OPEN_PROJECTS, help="Projects assigned to the open (tuning) half.")
    parser.add_argument("--sealed", nargs="*", default=DEFAULT_SEALED_PROJECTS, help="Projects assigned to the sealed half.")
    args = parser.parse_args()

    if not args.suite:
        raise SystemExit("Pass --suite or set SUITE to the directory holding git/<project> and dependencies.")
    suite = Path(args.suite).resolve()

    if args.project:
        configs = all_project_configs(suite)
        cfg = configs[args.project]
        repo = suite / "git" / cfg["git"]
        base = args.base or LF.git_run(repo, "rev-list", "-1", f"--before={args.cutoff}", "HEAD").stdout.decode().strip()
        if not base:
            raise SystemExit(f"Could not find base commit before {args.cutoff} in {repo}.")
        commit_count, candidates = collect_candidates(repo, base, cfg, args.cutoff)
        print(f"[{cfg['id']}] base {base[:9]} cutoff {args.cutoff} commits {commit_count} candidates {len(candidates)}", flush=True)
        passes = [
            run_pass(suite, repo, base, args.cutoff, candidates, cfg, i + 1, args.workers, args.seconds)
            for i in range(args.passes)
        ]
        export_confirmed_key(suite, cfg["id"], base, {c["h"] for c in candidates}, passes, lines_at(repo, base))

    if args.write_manifest:
        write_manifest(suite, args.cutoff, args.open, args.sealed)


if __name__ == "__main__":
    main()
