// The real terminal: raw mode, keys, mouse, resize, and leaving it as we found it.

export type Key =
  | { type: "text"; text: string }
  | { type: "key"; name: string; ctrl?: boolean; alt?: boolean }
  | { type: "wheel"; by: number }
  | { type: "click"; x: number; y: number }

const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h"
const LEAVE = "\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l"

const NAMES: Record<string, string> = {
  "[A": "up", "[B": "down", "[C": "right", "[D": "left", "[H": "home", "[F": "end", "OA": "up", "OB": "down", "OC": "right", "OD": "left",
  "OH": "home", "OF": "end", "[1~": "home", "[3~": "delete", "[4~": "end", "[5~": "pageup", "[6~": "pagedown", "[Z": "backtab",
} // biome-ignore format: a table

/** Splits raw input into keys. Returns what is left over when a sequence or a paste is cut in half. */
export function readKeys(input: string): { keys: Key[]; rest: string } {
  const keys: Key[] = []
  let s = input
  while (s.length > 0) {
    if (s.startsWith("\x1b[200~")) {
      const end = s.indexOf("\x1b[201~")
      if (end === -1) return { keys, rest: s }
      keys.push({ type: "text", text: s.slice(6, end).replace(/\r\n?/g, "\n") })
      s = s.slice(end + 6)
      continue
    }
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s)
    if (mouse) {
      const button = Number(mouse[1])
      if (button === 64 || button === 65) keys.push({ type: "wheel", by: button === 64 ? -3 : 3 })
      else if (button === 0 && mouse[4] === "M")
        keys.push({ type: "click", x: Number(mouse[2]) - 1, y: Number(mouse[3]) - 1 })
      s = s.slice(mouse[0].length)
      continue
    }
    const sequence = /^\x1b(\[[0-9;?]*[ -/]*[@-~]|O[A-Z])/.exec(s)
    if (sequence) {
      const name = NAMES[sequence[1]!] ?? NAMES[sequence[1]!.replace(/1;\d/, "")]
      if (name) keys.push({ type: "key", name })
      s = s.slice(sequence[0].length)
      continue
    }
    if (/^\x1b\[[0-9;<?]*$/.test(s)) return { keys, rest: s }
    if (s[0] === "\x1b") {
      if (s[1] === "\r") {
        keys.push({ type: "key", name: "enter", alt: true })
        s = s.slice(2)
      } else {
        keys.push({ type: "key", name: "escape" })
        s = s.slice(1)
      }
      continue
    }
    const code = s.charCodeAt(0)
    if (code === 13) keys.push({ type: "key", name: "enter" })
    else if (code === 10) keys.push({ type: "key", name: "enter", alt: true })
    else if (code === 9) keys.push({ type: "key", name: "tab" })
    else if (code === 127 || code === 8) keys.push({ type: "key", name: "backspace" })
    else if (code < 32) keys.push({ type: "key", name: String.fromCharCode(code + 96), ctrl: true })
    else {
      const run = /^[^\x00-\x1f\x7f]+/.exec(s)![0]
      keys.push({ type: "text", text: run })
      s = s.slice(run.length)
      continue
    }
    s = s.slice(1)
  }
  return { keys, rest: "" }
}

export interface Terminal {
  size: () => { width: number; height: number }
  write: (data: string) => void
  close: () => void
}

export function openRawTerminal(onKey: (key: Key) => void, onResize: () => void): Terminal {
  const { stdin, stdout } = process
  // A character or a key can arrive in two pieces.
  const decoder = new TextDecoder()
  let pending = ""
  let held: Timer | undefined
  let closed = false
  const feed = (text: string) => {
    const { keys, rest } = readKeys(text)
    pending = rest
    for (const key of keys) onKey(key)
  }
  const onData = (data: Buffer) => {
    clearTimeout(held)
    const text = pending + decoder.decode(data, { stream: true })
    // Escape on its own is a key, and it is also how most other keys begin. Time tells them apart.
    const cut = ["\x1b", "\x1bO"].find((half) => text.endsWith(half))?.length ?? 0
    const start = text.length - cut
    feed(text.slice(0, start))
    pending += text.slice(start)
    if (start < text.length && pending.length <= 2) held = setTimeout(() => feed(pending), 40)
  }
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(held)
    stdin.off("data", onData)
    stdout.off("resize", onResize)
    process.off("exit", close)
    stdin.setRawMode(false)
    stdin.pause()
    stdout.write(LEAVE)
  }
  stdin.setRawMode(true)
  stdin.resume()
  stdin.on("data", onData)
  stdout.on("resize", onResize)
  process.on("exit", close)
  for (const signal of ["SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => {
      close()
      process.exit(143)
    })
  stdout.write(ENTER)
  return {
    size: () => ({ width: stdout.columns || 80, height: stdout.rows || 24 }),
    // Synchronised output: the terminal shows whole frames, never half of one.
    write: (data) => void (closed || stdout.write(`\x1b[?2026h${data}\x1b[?2026l`)),
    close,
  }
}
