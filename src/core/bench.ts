// A bench is a throwaway copy of the repository where commands may run.
//
// Every command a model writes runs on a bench, never in the real tree. What is
// missing from a bench cannot influence whoever works there: that is how the
// auditors' tree comes to have no comments, tests, docs or history in it.
import { existsSync, lstatSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, normalize, relative } from "node:path"
import { familyOf } from "./lex.ts"
import { type Sealed, seal, stateDir } from "./seal.ts"
import { ARTIFACTS, sha } from "./tree.ts"

export type Jail = "bwrap" | "none"

export interface Receipt {
  command: string
  exit: number
  /** The command outlived its limit and was killed. */
  timedOut: boolean
  stdout: string
  stderr: string
  /** Fingerprint of the tree the command ran against. */
  tree: string
  jail: Jail
  at: string
  ms: number
}

export class NoJail extends Error {
  constructor() {
    super("No sandbox: install bubblewrap (bwrap), or pass --no-sandbox to let model-written commands run unconfined.")
  }
}

const OUTPUT_CAP = 48_000
const WORK = "/tmp/bench"
/** Everything people keep on a machine. Hidden whole, then only toolchains are put back. */
const PRIVATE = [homedir(), "/home", "/root", "/Users", "/mnt", "/media", "/srv"]
/** Sockets of Docker, systemd and friends. A command that can talk to those is not confined by anything here. */
const SOCKETS = ["/run", "/var/run"]
// biome-ignore format: one list
const TOOLCHAINS = [
  ".bun", ".cargo", ".rustup", ".nvm", ".volta", ".fnm", ".pyenv", ".rbenv", ".asdf", ".sdkman", "go", ".local/bin", ".local/lib",
  ".local/share/mise", ".local/share/uv", ".local/share/pnpm",
].map((name) => join(homedir(), name))
// biome-ignore format: one list
const PASS_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "GOROOT", "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "BUN_INSTALL", "NVM_DIR", "JAVA_HOME"]

let bwrapWorks: boolean | undefined

export function findJail(allowNone: boolean): Jail | undefined {
  if (bwrapWorks === undefined) {
    const bin = Bun.which("bwrap")
    bwrapWorks =
      bin !== null &&
      Bun.spawnSync([bin, "--ro-bind", "/", "/", "--unshare-all", "--dev", "/dev", "--proc", "/proc", "true"])
        .exitCode === 0
  }
  return bwrapWorks ? "bwrap" : allowNone ? "none" : undefined
}

export interface BenchOptions {
  root: string
  paths: string[]
  jail: Jail | undefined
  /** Where installed dependencies live, when that is not `root`. */
  modules?: string
  /** Rewrites a file on its way in: the veil, a planted defect, a patch. */
  rewrite?: (path: string, text: string) => string
  /** Stops whatever is running on the bench. */
  signal?: AbortSignal
}

/** Repros of runaway loops have eaten all memory there was. When Linux looks for somebody to kill, it should find them and not Ripper. */
const FIRST_TO_GO = '{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null; exec "$@"'

export class Bench {
  private constructor(
    readonly dir: string,
    /** Hidden from commands, because its README would undo everything the bench removed. */
    private readonly origin: string,
    /** Directories of installed dependencies, relative to the origin. */
    private readonly modules: string[],
    private readonly jail: Jail | undefined,
    readonly print: string,
    private readonly signal: AbortSignal | undefined,
  ) {}

  static async raise(options: BenchOptions): Promise<Bench> {
    const home = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ripper", "benches")
    await mkdir(home, { recursive: true })
    const dir = await mkdtemp(join(home, "b-"))
    const prints: string[] = []
    await inBatches(options.paths, 64, async (path) => {
      const from = join(options.root, path)
      const to = join(dir, path)
      await mkdir(dirname(to), { recursive: true })
      const bytes = await readFile(from)
      const text = options.rewrite && !bytes.includes(0) ? options.rewrite(path, bytes.toString("utf8")) : undefined
      const body = text ?? bytes
      await writeFile(to, body, { mode: (await stat(from)).mode & 0o777 })
      prints.push(`${path}\0${sha(typeof body === "string" ? Buffer.from(body) : body)}`)
    })
    const origin = options.modules ?? options.root
    // Vendored code that is part of the project was copied with it, and may be what is on trial.
    const copied = (modules: string) => options.paths.some((path) => path.startsWith(`${modules}/`) && familyOf(path))
    const modules = (await moduleDirs(origin)).filter((path) => !copied(path))
    if (options.jail === "none")
      for (const path of modules) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await symlink(join(origin, path), join(dir, path)).catch(() => {})
      }
    prints.sort((a, b) => (a < b ? -1 : 1))
    return new Bench(dir, origin, modules, options.jail, sha(prints.join("\n")), options.signal)
  }

  /**
   * Resolves a path inside the bench. Commands can leave links behind, and this
   * code is not in the jail: following one would read or write the real machine.
   */
  private async at(path: string): Promise<string> {
    const clean = normalize(isAbsolute(path) ? relative(WORK, path) : path)
    const outside = () => new Error(`${path} is outside the bench`)
    if (clean.startsWith("..") || isAbsolute(clean)) throw outside()
    const home = await realpath(this.dir)
    let at = this.dir
    for (const part of clean.split("/")) {
      at = join(at, part)
      const real = await realpath(at).catch(() => undefined)
      if (real !== undefined && real !== home && !real.startsWith(`${home}/`)) throw outside()
      // A link to nowhere does not resolve, but writing to it would still create its target.
      if (real === undefined && (await lstat(at).catch(() => undefined))) throw outside()
    }
    return at
  }

  read = async (path: string): Promise<string> => readFile(await this.at(path), "utf8")

  bytes = async (path: string): Promise<Uint8Array> => readFile(await this.at(path))

  async write(path: string, content: string | Uint8Array): Promise<void> {
    const to = await this.at(path)
    await mkdir(dirname(to), { recursive: true })
    await writeFile(to, content)
  }

  /**
   * What the bench holds now. It never asks git: a command may have left a
   * repository here whose configuration names a program to run.
   */
  async files(known: ReadonlySet<string>): Promise<string[]> {
    const under = new Set(
      [...known].flatMap((path) => path.split("/").map((_, i, parts) => parts.slice(0, i).join("/"))),
    )
    const visit = async (dir: string): Promise<string[]> => {
      const entries = await readdir(join(this.dir, dir), { withFileTypes: true })
      const nested = entries.map(async (entry) => {
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) return ARTIFACTS.has(entry.name) && !under.has(path) ? [] : visit(path)
        // A file called .git can point git at a directory of somebody's choosing.
        return entry.isFile() && entry.name !== ".git" ? [path] : []
      })
      return (await Promise.all(nested)).flat()
    }
    return visit("")
  }

  async run(command: string, limitMs = 60_000): Promise<Sealed<Receipt>> {
    if (!this.jail) throw new NoJail()
    this.signal?.throwIfAborted()
    const started = performance.now()
    const env = Object.fromEntries(PASS_ENV.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])))
    const words = this.jail === "bwrap" ? this.jailed(command) : ["sh", "-c", command]
    const proc = Bun.spawn(["sh", "-c", FIRST_TO_GO, "sh", ...words], {
      cwd: this.dir,
      env: { ...env, CI: "1", NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // A group of its own, so that whatever the command started can be stopped with it. The sandbox does that by itself.
      detached: this.jail === "none",
    })
    const stop = () => {
      if (this.jail === "bwrap") return proc.kill("SIGKILL")
      try {
        process.kill(-proc.pid, "SIGKILL")
      } catch {
        // Nobody is left in the group.
      }
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, limitMs)
    this.signal?.addEventListener("abort", stop)
    const [out, err] = [tail(proc.stdout), tail(proc.stderr)]
    const exit = await proc.exited
    clearTimeout(timer)
    this.signal?.removeEventListener("abort", stop)
    stop()
    const [stdout, stderr] = await Promise.all([out.settle(), err.settle()])
    this.signal?.throwIfAborted()
    const ms = Math.round(performance.now() - started)
    return seal({
      command,
      exit,
      timedOut,
      stdout,
      stderr,
      tree: this.print,
      jail: this.jail,
      at: new Date().toISOString(),
      ms,
    })
  }

  dispose = (): Promise<void> => rm(this.dir, { recursive: true, force: true })

  /** A read-only machine with no network, no personal files and no original repository. */
  private jailed(command: string): string[] {
    const args = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"]
    const secret = [dirname(this.dir), stateDir(), this.origin]
    const hidden = [...PRIVATE, ...secret].filter((path) => existsSync(path) && !path.startsWith("/tmp"))
    const sockets = SOCKETS.filter((path) => existsSync(path) && !lstatSync(path).isSymbolicLink())
    for (const path of new Set([...hidden, ...sockets])) args.push("--tmpfs", path)
    // NixOS keeps its programs under /run.
    if (existsSync("/run/current-system")) args.push("--ro-bind", "/run/current-system", "/run/current-system")
    const onPath = (process.env.PATH ?? "")
      .split(":")
      .map((dir) => (dir.endsWith("/bin") && !dir.endsWith(".local/bin") ? dirname(dir) : dir))
    const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`)
    const shown = [...new Set([...TOOLCHAINS, ...onPath])].filter(
      (path) =>
        PRIVATE.some((dir) => within(path, dir)) &&
        !PRIVATE.includes(path) &&
        !secret.some((dir) => within(path, dir)) &&
        existsSync(path),
    )
    for (const path of shown) args.push("--ro-bind", path, path)
    // ~/go holds tools, and it can also hold the very project that is on trial.
    for (const path of hidden) if (shown.some((dir) => within(path, dir))) args.push("--tmpfs", path)
    for (const path of ["credentials", "credentials.toml"].map((name) => join(homedir(), ".cargo", name)))
      if (existsSync(path)) args.push("--ro-bind", "/dev/null", path)
    args.push("--bind", this.dir, WORK)
    for (const path of this.modules) args.push("--ro-bind", join(this.origin, path), join(WORK, path))
    args.push("--chdir", WORK, "--unshare-all", "--die-with-parent", "--new-session", "sh", "-c", command)
    return args
  }
}

/** Installed dependencies are mounted read-only from the real tree instead of being copied. */
async function moduleDirs(root: string): Promise<string[]> {
  const found: string[] = []
  const visit = async (dir: string, depth: number) => {
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.name === "node_modules" || entry.name === ".venv" || entry.name === "vendor") found.push(path)
      else if (depth < 2 && !entry.name.startsWith(".")) await visit(path, depth + 1)
    }
  }
  await visit("", 0)
  return found
}

/** Reads the end of a stream. `settle` is for once the command is over: something that got away may hold the pipe open for ever. */
function tail(stream: ReadableStream<Uint8Array>): { settle: () => Promise<string> } {
  let kept = ""
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  const drained = (async () => {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      kept += decoder.decode(next.value, { stream: true })
      if (kept.length > OUTPUT_CAP * 2) kept = kept.slice(-OUTPUT_CAP)
    }
  })()
  return {
    async settle() {
      const timer = setTimeout(() => void reader.cancel(), 5_000)
      await drained
      clearTimeout(timer)
      return kept.slice(-OUTPUT_CAP)
    },
  }
}

export async function inBatches<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values()
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      for (const item of queue) await work(item)
    }),
  )
}
