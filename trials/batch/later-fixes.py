# later-fixes.py <project> <workers> <seconds>: list hidden bugs from later fixes. A fix counts when its own test
# fails on the old code and passes once only the fix is added, and it breaks no other test in those files. No model.
import collections
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess as sp
import sys
import threading
import time

TEST_MARKER = ".test."
GO_TEST_SUFFIX = "_test.go"
FIX_PREFIX_RE = re.compile(r"^\W*(?:bug)?fix", re.I)
FIX_WORD_RE = re.compile(r"\bfix(?:es|ed)?\b", re.I)
PY_TEST_RE = re.compile(r"(^|/)test_[^/]*\.py$")
TS_SRC_RE = re.compile(r"\.tsx?$")
HONO_FAIL_RE = re.compile(r"^[ \t]*(?:FAIL|×)[ \t]+([^\n]+)", re.M)
PY_FAIL_RE = re.compile(r"^(?:FAILED|ERROR) (\S+)", re.M)
GO_FAIL_RE = re.compile(r"^[ \t]*--- FAIL: (\S+)", re.M)
GO_PANIC_RE = re.compile(r"^panic: ", re.M)


def strip_duration(text: str) -> str:
    parts = text.rsplit(None, 1)
    if len(parts) == 2 and parts[1].endswith("s"):
        num = parts[1][:-2] if parts[1].endswith("ms") else parts[1][:-1]
        if num.isdigit():
            return parts[0]
    return text


FALLBACK_PATH = "/root/.bun/bin:/opt/node22/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin"


def find_go() -> str:
    found = shutil.which("go")
    path = os.path.abspath(found) if found else "/usr/local/go/bin/go"
    if path == "/mnt" or path.startswith("/mnt/"):
        raise SystemExit(f"Go binary {path} is under /mnt, which the sandbox masks with tmpfs.")
    return path


def build_configs(suite: Path) -> dict[str, dict]:
    s = str(suite)
    return {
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
        },
        "crush": {
            "id": "crush",
            "git": "crush",
            "src": lambda f: f.endswith(".go") and not f.endswith(GO_TEST_SUFFIX),
            "test": lambda f: f.endswith(GO_TEST_SUFFIX) or "/testdata/" in f,
            "run": lambda f: f.endswith(GO_TEST_SUFFIX),
            "cmd": lambda fs: [find_go(), "test", "-count=1", "-timeout", "80s", *sorted({"./" + os.path.dirname(f) for f in fs})],
            "env": {"GOPATH": f"{s}/gopath", "GOCACHE": f"{s}/gocache", "GOFLAGS": "-mod=mod", "GOPROXY": "off", "GOTOOLCHAIN": "local"},
            "fails": lambda o: GO_FAIL_RE.findall(o),
            "broken": lambda o: "[build failed]" in o or "[setup failed]" in o,
            "cut": lambda o: GO_PANIC_RE.search(o) is not None,
        },
    }


def git_run(wt: Path, *args: str, inp: bytes | None = None) -> sp.CompletedProcess[bytes]:
    return sp.run(["git", "-C", str(wt), *args], capture_output=True, input=inp)


def collect_candidates(repo: Path, base: str, cfg: dict) -> tuple[int, list[dict]]:
    log_out = git_run(repo, "log", "--no-merges", "--format=@%H\t%cs\t%s", "--name-status", f"{base}..HEAD").stdout.decode()
    rows: list[dict] = []
    cur: dict | None = None
    for line in log_out.splitlines():
        if line.startswith("@"):
            h, d, s = line[1:].split("\t", 2)
            cur = {"h": h, "d": d, "s": s, "f": []}
            rows.append(cur)
        elif line and cur is not None:
            cur["f"].append(line.split("\t"))

    candidates: list[dict] = []
    for row in rows:
        if not (FIX_PREFIX_RE.search(row["s"]) or FIX_WORD_RE.search(row["s"])):
            continue
        src = [f for f in row["f"] if cfg["src"](f[-1])]
        tst = [f[-1] for f in row["f"] if cfg["test"](f[-1])]
        if 1 <= len(src) <= 3 and any(cfg["run"](x) for x in tst) and all(f[0] == "M" for f in src):
            candidates.append({"h": row["h"], "d": row["d"], "s": row["s"], "src": [f[-1] for f in src], "tst": tst})
    return len(rows), candidates


def run_tests(suite: Path, wt: Path, files: list[str], worker_id: int, cfg: dict) -> dict | None:
    home = suite / f"home-{cfg['id']}{worker_id}"
    (home / "tmp").mkdir(parents=True, exist_ok=True)
    fs = [f for f in files if cfg["run"](f) and (wt / f).exists()]
    env = {
        "HOME": str(home),
        "TMPDIR": str(home / "tmp"),
        "PATH": f"{os.environ['PATH']}:{FALLBACK_PATH}" if os.environ.get("PATH") else FALLBACK_PATH,
        "CI": "1",
        "NO_COLOR": "1",
        **cfg["env"],
    }
    jail = [
        "nice", "-n", "15", "bwrap", "--unshare-all", "--die-with-parent", "--clearenv",
        "--ro-bind", "/", "/", "--tmpfs", "/mnt", "--proc", "/proc", "--dev", "/dev",
        "--bind", str(suite), str(suite), "--chdir", str(wt),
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
    """Whether the run got to its end. Otherwise, a test that is not among the failures may never have run."""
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
    if cfg["id"] == "hono" and not (wt / "node_modules").exists():
        (wt / "node_modules").symlink_to(suite / "hono-base" / "node_modules")
    return wt


def main() -> None:
    suite_env = os.environ.get("SUITE")
    if not suite_env:
        raise SystemExit("Set SUITE to the directory containing git/<project> and dependencies.")
    suite = Path(suite_env).resolve()
    configs = build_configs(suite)
    if len(sys.argv) < 4 or sys.argv[1] not in configs:
        raise SystemExit(f"Usage: {sys.argv[0]} <{'|'.join(configs)}> <workers> <seconds>")

    cfg = configs[sys.argv[1]]
    project_id = cfg["id"]
    workers = int(sys.argv[2])
    budget = float(sys.argv[3])
    repo = suite / "git" / cfg["git"]
    started = time.time()

    base = git_run(repo, "rev-list", "-1", "--before=2026-12-08T12:00:00Z", "HEAD").stdout.decode().strip()
    commit_count, candidates = collect_candidates(repo, base, cfg)

    out_path = suite / f"try-{project_id}.json"
    if out_path.exists():
        with out_path.open("r", encoding="utf-8") as fh:
            done: dict = json.load(fh)
    else:
        done = {}

    print(project_id, "base", base[:9], "commits", commit_count, "candidates", len(candidates), "done", len(done), flush=True)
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
    print(len(done), "of", len(candidates), dict(collections.Counter(v["why"] for v in done.values())), round(time.time() - started), "s")


if __name__ == "__main__":
    main()
