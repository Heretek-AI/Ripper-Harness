// What a data file says, whatever it looks like.

const READERS: Record<string, ((text: string) => unknown) | undefined> = {
  json: JSON.parse,
  toml: Bun.TOML.parse,
  yaml: Bun.YAML.parse,
  yml: Bun.YAML.parse,
}

/** Whether two files say the same. Undefined when nothing here can read the first. */
export function sameData(path: string, a: string, b: string): boolean | undefined {
  const read = READERS[path.slice(path.lastIndexOf(".") + 1)]
  let before: unknown
  try {
    before = read?.(a)
  } catch {
    return undefined
  }
  if (!read) return undefined
  try {
    return Bun.deepEquals(before, read(b), true)
  } catch {
    return false
  }
}
