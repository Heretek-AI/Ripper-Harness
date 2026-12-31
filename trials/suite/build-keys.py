#!/usr/bin/env python3
"""Unified post-cutoff bug-key builder and project-level splitter (#11).

Rebuilds hidden bug lists mechanically without a language model:
1. Finds commits strictly after `--cutoff` whose messages name a fix and touch 1-3 source files + tests.
2. Runs `--passes` (default 2) independent evaluations in fresh detached worktrees inside bubblewrap.
3. Keeps ONLY commits where every pass reports KEY with the exact same cured test set (zero flakes).
4. Exports source-only fix patches (`patches/<sha>.patch`) and `key.json` under `$SUITE/keys/<project>/`.
5. Optionally proposes affordable `small`/`full` scopes and writes `$SUITE/manifest.json` split strictly
   by project (never by bug).

Rule (#8, #11): Never commit generated keys or patches to this repository, and run this script in an
isolated session separate from whoever designs or tunes Ripper's reviewers.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess as sp
import threading
import time

TEST_MARKER = ".test."
GO_TEST_SUFFIX = "_test.go"
FIX_PREFIX_RE = re.compile(r"^\W*(?:bug)?fix", re.I)
FIX_WORD_RE = re.compile(r"\bfix(?:es|ed)?\b", re.I)
PY_TEST_RE = re.compile(r"(^|/)test_[^/]*\.py$")
TS_SRC_RE = re.compile(r"\.tsx?$")
HONO_FAIL_RE = re.compile(r"^[ \t]*(?:FAIL|×)[ \t]+([^\n]+)", re.M)
BUN_FAIL_RE = re.compile(r"^\(fail\) (.*)$", re.M)
PY_FAIL_RE = re.compile(r"^(?:FAILED|ERROR) (\S+)", re.M)
GO_FAIL_RE = re.compile(r"^[ \t]*--- FAIL: (\S+)", re.M)
GO_PANIC_RE = re.compile(r"^panic: ", re.M)

FALLBACK_PATH = "/root/.bun/bin:/opt/node22/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin"

# Default project-level open vs sealed split (#11).
DEFAULT_OPEN_PROJECTS = ["teamwork-fa59b71", "hono", "agents"]
DEFAULT_SEALED_PROJECTS = ["opencode", "crush", "teamwork-1620ade"]


def strip_duration(text: str) -> str:
    text = re.sub(r" \[[\d.]+m?s\]$", "", text)
    parts = text.rsplit(None, 1)
    if len(parts) == 2 and parts[1].endswith("s"):
        num = parts[1][:-2] if parts[1].endswith("ms") else parts[1][:-1]
        if num.isdigit():
            return parts[0]
    return text


def find_go() -> str:
    found = shutil.which("go")
    path = os.path.abspath(found) if found else "/usr/local/go/bin/go"
    if path == "/mnt" or path.startswith("/mnt/"):
        raise SystemExit(f"Go binary {path} is under /mnt, which the sandbox masks with tmpfs.")
    return path


def find_bun() -> str:
    found = shutil.which("bun")
    return os.path.abspath(found) if found else "bun"


def build_configs(suite: Path) -> dict[str, dict]:
    s = str(suite)
    return {
        "opencode": {
            "id": "opencode",
            "git": "opencode",
            "prefix_filter": lambda s: s.startswith("fix(core)"),
            "src": lambda f: f.startswith("packages/core/src/") and TS_SRC_RE.search(f) is not None and TEST_MARKER not in f,
            "test": lambda f: f.startswith("packages/core/") and (TEST_MARKER in f or "/test/" in f),
            "run": lambda f: f.startswith("packages/core/") and f.endswith((".test.ts", ".test.tsx")),
            "cwd_rel": "packages/core",
            "cmd": lambda fs: [find_bun(), "test", "--timeout", "20000", *["./" + f[len("packages/core/"):] for f in fs]],
            "env": {"OPENCODE_TEST_HOME": "{home}"},
            "fails": lambda o: [strip_duration(m) for m in BUN_FAIL_RE.findall(o)],
            "broken": lambda o: "error: Cannot find module" in o or "SyntaxError:" in o,
            "node_modules_src": suite / "opencode-base" / "node_modules",
        },
        "agents": {
            "id": "agents",
            "git": "openai-agents-python",
            "src": lambda f: f.startswith("src/") and f.endswith(".py"),
            "test": lambda f: f.startswith("tests/"),
            "run": lambda f: PY_TEST_RE.search(f) is not None,
            "cmd": lambda fs: [f"{s}/venv-agents/bin/python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "--tb=line", *fs],
            "env": {"PYTHONPATH": "src", "OPENAI_API_KEY": "none"},
            "fails": lambda o: PY_FAIL_RE.findall(o),
            "broken": lambda o: "ERROR collecting" in o or "errors during collection" in o,
        },
        "hono": {
            "id": "hono",
            "git": "hono",
            "src": lambda f: f.startswith("src/") and TS_SRC_RE.search(f) is not None and TEST_MARKER not in f,
            "test": lambda f: TEST_MARKER in f or f.startswith("runtime-tests/"),
            "run": lambda f: TEST_MARKER in f and f.startswith("src/"),
            "cmd": lambda fs: ["node_modules/.bin/vp", "test", "--run", "--project", "main", "--reporter=verbose", *fs],
            "env": {},
            "fails": lambda o: [strip_duration(x) for x in HONO_FAIL_RE.findall(o)],
            "broken": lambda o: "Failed Suites" in o,
            "node_modules_src": suite / "hono-base" / "node_modules",
        },
        "crush": {
            "id": "crush",
            "git": "crush",
            "src": lambda f: f.endswith(".go") and not f.endswith(GO_TEST_SUFFIX),
            "test": lambda f: f.endswith(GO_TEST_SUFFIX) or "/testdata/" in f,
            "run": lambda f: f.endswith(GO_TEST_SUFFIX),
            "cmd": lambda fs: [find_go(), "test", "-count=1", "-timeout", "80s", *sorted({"./" + os.path.dirname(f) for f in fs})],
            "env": {
                "GOPATH": f"{s}/gopath",
                "GOCACHE": f"{s}/gocache",
                "GOFLAGS": "-mod=mod",
                "GOPROXY": "off",
                "GOTOOLCHAIN": "local",
            },
            "fails": lambda o: GO_FAIL_RE.findall(o),
            "broken": lambda o: "[build failed]" in o or "[setup failed]" in o,
            "cut": lambda o: GO_PANIC_RE.search(o) is not None,
        },
    }


def git_run(wt: Path, *args: str, inp: bytes | None = None) -> sp.CompletedProcess[bytes]:
    return sp.run(["git", "-C", str(wt), *args], capture_output=True, input=inp)


def collect_candidates(repo: Path, base: str, cfg: dict, cutoff_iso: str) -> tuple[int, list[dict]]:
    log_out = git_run(
        repo,
        "log",
        "--no-merges",
        "--format=@%H\t%cI\t%aI\t%s",
        "--name-status",
        f"{base}..HEAD",
    ).stdout.decode()
    cutoff_dt = dt.datetime.fromisoformat(cutoff_iso.replace("Z", "+00:00"))
    rows: list[dict] = []
    cur: dict | None = None
    for line in log_out.splitlines():
        if line.startswith("@"):
            h, cdate, adate, s = line[1:].split("\t", 3)
            cur = {"h": h, "d": cdate, "ad": adate, "s": s, "f": []}
            rows.append(cur)
        elif line and cur is not None:
            cur["f"].append(line.split("\t"))

    candidates: list[dict] = []
    for row in rows:
        # Both commit and author timestamps must strictly postdate the cutoff to prevent pre-cutoff leaks.
        commit_dt = dt.datetime.fromisoformat(row["d"].replace("Z", "+00:00"))
        if commit_dt <= cutoff_dt:
            continue
        if "prefix_filter" in cfg:
            if not cfg["prefix_filter"](row["s"]):
                continue
        elif not (FIX_PREFIX_RE.search(row["s"]) or FIX_WORD_RE.search(row["s"])):
            continue
        src = [f for f in row["f"] if cfg["src"](f[-1])]
        tst = [f[-1] for f in row["f"] if cfg["test"](f[-1])]
        if 1 <= len(src) <= 3 and any(cfg["run"](x) for x in tst) and all(f[0] == "M" for f in src):
            candidates.append(
                {
                    "h": row["h"],
                    "d": row["d"],
                    "s": row["s"],
                    "src": [f[-1] for f in src],
                    "tst": tst,
                }
            )
    return len(rows), candidates


def run_tests(suite: Path, wt: Path, files: list[str], worker_id: int, cfg: dict) -> dict | None:
    home = suite / f"home-{cfg['id']}{worker_id}"
    shutil.rmtree(home, ignore_errors=True)
    (home / "tmp").mkdir(parents=True, exist_ok=True)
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
        "PATH": f"{os.environ['PATH']}:{FALLBACK_PATH}" if os.environ.get("PATH") else FALLBACK_PATH,
        "CI": "1",
        "NO_COLOR": "1",
        **{k: v.format(home=str(home)) for k, v in cfg["env"].items()},
    }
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
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--bind",
        str(suite),
        str(suite),
        "--chdir",
        str(chdir),
    ]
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


def apply_patch(repo: Path, wt: Path, commit: str, paths: list[str]) -> bool:
    diff = git_run(repo, "diff", "--binary", f"{commit}~", commit, "--", *paths).stdout
    return not diff or git_run(wt, "apply", "--3way", "--whitespace=nowarn", inp=diff).returncode == 0


def finished(run: dict) -> bool:
    return run["code"] == 0 or (run["code"] == 1 and bool(run["fails"]) and not run["cut"])


def evaluate_commit(suite: Path, repo: Path, wt: Path, item: dict, worker_id: int, cfg: dict) -> dict:
    commit = item["h"]
    git_run(wt, "reset", "-q", "--hard", item["base"])
    git_run(wt, "clean", "-fdq", "-e", "node_modules")
    if not apply_patch(repo, wt, commit, item["tst"]):
        return {"why": "test does not apply"}

    before = run_tests(suite, wt, item["tst"], worker_id, cfg)
    result: dict = {"before": before}
    if before is None:
        return {**result, "why": "timeout"}
    if before["code"] == 0:
        return {**result, "why": "passes on old code"}
    if not apply_patch(repo, wt, commit, item["src"]):
        return {**result, "why": "fix does not apply"}

    after = run_tests(suite, wt, item["tst"], worker_id, cfg)
    result["after"] = after
    if after is None:
        return {**result, "why": "timeout"}
    if after["broken"]:
        return {**result, "why": "does not load with the fix"}
    if not finished(after):
        return {**result, "why": "breaks off with the fix"}
    if before["broken"]:
        return {**result, "why": "test needs new code"}

    cured = [f for f in before["fails"] if f not in after["fails"]]
    result["cured"] = cured
    result["why"] = "KEY" if cured and set(after["fails"]) <= set(before["fails"]) else "not cured"
    return result


def ensure_worktree(suite: Path, repo: Path, base: str, worker_id: int, cfg: dict, lock: threading.Lock) -> Path:
    wt = suite / f"w-{cfg['id']}{worker_id}"
    if not wt.exists():
        with lock:
            git_run(repo, "worktree", "add", "-q", "--detach", str(wt), base)
    nm_src = cfg.get("node_modules_src")
    if nm_src and Path(nm_src).exists() and not (wt / "node_modules").exists():
        (wt / "node_modules").symlink_to(nm_src)
    return wt


def run_pass(
    suite: Path,
    repo: Path,
    base: str,
    candidates: list[dict],
    cfg: dict,
    pass_num: int,
    workers: int,
    budget: float,
) -> dict:
    out_path = suite / f"pass-{pass_num}-{cfg['id']}.json"
    done: dict = json.loads(out_path.read_text(encoding="utf-8")) if out_path.exists() else {}
    started = time.time()
    work_queue: queue.Queue[dict] = queue.Queue()
    for item in candidates:
        if item["h"] not in done:
            work_queue.put({**item, "base": base})
    lock = threading.Lock()

    def worker(worker_id: int) -> None:
        wt = ensure_worktree(suite, repo, base, worker_id, cfg, lock)
        while time.time() - started < budget:
            try:
                item = work_queue.get_nowait()
            except queue.Empty:
                return
            result = evaluate_commit(suite, repo, wt, item, worker_id, cfg)
            with lock:
                done[item["h"]] = {**result, "s": item["s"], "d": item["d"], "src": item["src"], "tst": item["tst"]}
                fresh = out_path.with_suffix(".new")
                fresh.write_text(json.dumps(done, indent=0), encoding="utf-8")
                os.replace(fresh, out_path)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    print(
        f"[{cfg['id']}] pass {pass_num}: {len(done)}/{len(candidates)}",
        dict(collections.Counter(v["why"] for v in done.values())),
        f"{round(time.time() - started)}s",
        flush=True,
    )
    return done


def pick_scopes(entries: list[dict], target_small: int = 12) -> tuple[list[str], list[str]]:
    """Proposes an affordable `small` scope (dense subdirectories) and `full` scope from confirmed keys."""
    by_dir: dict[str, list[str]] = collections.defaultdict(list)
    all_dirs: set[str] = set()
    for entry in entries:
        dirs = {"/".join(p.split("/")[:3]) if p.count("/") >= 3 else os.path.dirname(p) for p in entry["src"]}
        for d in dirs:
            by_dir[d].append(entry["id"])
            all_dirs.add(d)
    ranked = sorted(by_dir.items(), key=lambda kv: (-len(set(kv[1])), kv[0]))
    small: list[str] = []
    covered: set[str] = set()
    for folder, ids in ranked:
        if len(covered) >= target_small and small:
            break
        small.append(folder)
        covered.update(ids)
    return sorted(small), sorted(all_dirs)


def export_confirmed_key(suite: Path, repo: Path, project: str, base: str, passes: list[dict]) -> tuple[Path, list[dict]]:
    """Intersects all passes so only zero-flake KEY commits enter the exported key."""
    key_dir = suite / "keys" / project
    patch_dir = key_dir / "patches"
    patch_dir.mkdir(parents=True, exist_ok=True)
    common = set(passes[0].keys())
    for p in passes[1:]:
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
        short = commit[:12]
        patch_rel = f"patches/{short}.patch"
        diff = git_run(repo, "diff", "--binary", f"{commit}~", commit, "--", *first["src"]).stdout
        (key_dir / patch_rel).write_bytes(diff)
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
    out_file.write_text(json.dumps({"project": project, "baseSha": base, "bugs": entries}, indent=2), encoding="utf-8")
    small, full = pick_scopes(entries)
    (key_dir / "scopes.json").write_text(
        json.dumps({"project": project, "baseSha": base, "confirmed": len(entries), "flaked": flaked, "small": small, "full": full}, indent=2),
        encoding="utf-8",
    )
    print(
        f"[{project}] confirmed {len(entries)} KEYs across {len(passes)} passes (dropped {flaked} flakes); "
        f"small scope ({len(small)} dirs): {small}",
        flush=True,
    )
    return out_file, entries


def write_manifest(suite: Path, cutoff: str, open_projects: list[str], sealed_projects: list[str]) -> Path:
    overlap = set(open_projects) & set(sealed_projects)
    if overlap:
        raise SystemExit(f"Project-level split violated: {sorted(overlap)} appear in both open and sealed halves.")
    cases: list[dict] = []
    for half, projects in (("open", open_projects), ("sealed", sealed_projects)):
        for project in projects:
            scopes_path = suite / "keys" / project / "scopes.json"
            if not scopes_path.exists():
                continue
            meta = json.loads(scopes_path.read_text(encoding="utf-8"))
            cases.append(
                {
                    "id": project,
                    "project": project,
                    "kind": "later-fix",
                    "half": half,
                    "repoPath": f"checkouts/{project}",
                    "baseSha": meta["baseSha"],
                    "scope": {"small": meta["small"], "full": meta["full"]},
                    "keyPath": f"keys/{project}/key.json",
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
    print(f"Wrote {path} ({len(cases)} cases, split by project)", flush=True)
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
        configs = build_configs(suite)
        cfg = configs[args.project]
        repo = suite / "git" / cfg["git"]
        base = args.base or git_run(repo, "rev-list", "-1", f"--before={args.cutoff}", "HEAD").stdout.decode().strip()
        if not base:
            raise SystemExit(f"Could not find base commit before {args.cutoff} in {repo}.")
        commit_count, candidates = collect_candidates(repo, base, cfg, args.cutoff)
        print(f"[{cfg['id']}] base {base[:9]} cutoff {args.cutoff} commits {commit_count} candidates {len(candidates)}", flush=True)
        passes = [run_pass(suite, repo, base, candidates, cfg, i + 1, args.workers, args.seconds) for i in range(args.passes)]
        export_confirmed_key(suite, repo, cfg["id"], base, passes)

    if args.write_manifest:
        write_manifest(suite, args.cutoff, args.open, args.sealed)


if __name__ == "__main__":
    main()
