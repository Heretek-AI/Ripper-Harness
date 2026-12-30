// What a JS or TS file means, whatever it looks like.

/** The program a file compiles to, or undefined when it does not parse. */
export function compile(path: string, text: string): string | undefined {
  const ext = path.slice(path.lastIndexOf(".") + 1).replace(/^[cm]/, "")
  try {
    return new Bun.Transpiler({ loader: ext as "ts", minifyWhitespace: true }).transformSync(text)
  } catch {
    return undefined
  }
}

export function sameProgram(path: string, a: string, b: string): boolean {
  const before = compile(path, a)
  return before === undefined || before === compile(path, b)
}
