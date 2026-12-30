// Colour, noise, and lines of coloured glyphs. The palette is the Heretek "void"
// theme from the ProxmoxVE site.

export type Rgb = number

function hsl(h: number, s: number, l: number): Rgb {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100)
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return (channel(0) << 16) | (channel(8) << 8) | channel(4)
}

export const HUE = {
  void: hsl(20, 10, 4),
  slate: hsl(20, 9, 6.5),
  panel: hsl(20, 8, 8.5),
  rule: hsl(18, 10, 14),
  edge: hsl(18, 12, 24),
  bone: hsl(36, 24, 86),
  ash: hsl(30, 8, 56),
  soot: hsl(28, 8, 34),
  steel: hsl(30, 6, 62),
  blood: hsl(356, 76, 54),
  gore: hsl(356, 70, 30),
  rust: hsl(20, 62, 52),
  scale: hsl(18, 55, 30),
  molten: hsl(34, 100, 62),
  white: hsl(44, 100, 92),
  verdigris: hsl(172, 38, 50),
  warp: hsl(276, 45, 66),
  brass: hsl(40, 55, 58),
} as const

export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp(t)
  const lerp = (shift: number) => Math.round(((a >> shift) & 255) + (((b >> shift) & 255) - ((a >> shift) & 255)) * k)
  return (lerp(16) << 16) | (lerp(8) << 8) | lerp(0)
}

/** Walks through several colours as t goes from 0 to 1. */
export function ramp(stops: Rgb[], t: number): Rgb {
  const at = clamp(t) * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(at))
  return mix(stops[i]!, stops[i + 1]!, at - i)
}

export const clamp = (n: number, low = 0, high = 1) => Math.min(high, Math.max(low, n))

/** A fixed random number for a place. */
export function speck(x: number, y: number, seed = 0): number {
  let h = (x * 374761393 + y * 668265263 + seed * 1274126177) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32
}

/** Smooth noise in 0..1: the shape rust grows in. */
export function noise(x: number, y: number, seed = 0): number {
  const at = (px: number, py: number) => {
    const [ix, iy] = [Math.floor(px), Math.floor(py)]
    const ease = (f: number) => f * f * (3 - 2 * f)
    const [fx, fy] = [ease(px - ix), ease(py - iy)]
    const top = speck(ix, iy, seed) * (1 - fx) + speck(ix + 1, iy, seed) * fx
    const low = speck(ix, iy + 1, seed) * (1 - fx) + speck(ix + 1, iy + 1, seed) * fx
    return top * (1 - fy) + low * fy
  }
  return (at(x, y) * 4 + at(x * 2.1, y * 2.1) * 2 + at(x * 4.3, y * 4.3)) / 7
}

export interface Ink {
  fg?: Rgb
  bg?: Rgb
  bold?: boolean
}

export interface Glyph extends Ink {
  c: string
}

export type Line = Glyph[]

const CONTROL = /[\x00-\x1f\x7f-\x9f]/g

/** Model output and file contents end up on screen, so nothing in them may steer the terminal. */
export const plain = (text: string) => text.replaceAll("\t", "  ").replace(CONTROL, "")

const segmenter = new Intl.Segmenter()

export function line(text: string, ink: Ink = {}): Line {
  const out: Line = []
  for (const { segment } of segmenter.segment(plain(text))) {
    const width = Bun.stringWidth(segment)
    if (width === 0) continue
    out.push({ c: segment, ...ink })
    // The second half of a wide character takes a cell but prints nothing.
    if (width > 1) out.push({ c: "", ...ink })
  }
  return out
}

export const joined = (...parts: Line[]): Line => parts.flat()

/** The first cells of a row. Half a wide character cannot be drawn, so a space takes its place. */
function clip(content: Line, width: number): Line {
  const kept = content.slice(0, width)
  if (kept.length > 0 && content[width]?.c === "") kept.push({ ...kept.pop()!, c: " " })
  return kept
}

export function fit(content: Line, width: number, ink: Ink = {}): Line {
  if (content.length <= width) return [...content, ...line(" ".repeat(width - content.length), ink)]
  return [...clip(content, Math.max(0, width - 1)), { ...content[width - 1]!, c: "…" }]
}

/** Puts one line at each end of a row. The left one gives way. */
export const spread = (left: Line, right: Line, width: number): Line =>
  clip([...fit(left, Math.max(0, width - right.length)), ...right], width)

/** Cuts a word that is longer than a row. A wide character goes to the next row whole. */
function chop(word: Line, width: number): Line[] {
  const rows: Line[] = []
  let rest = word
  while (rest.length > width) {
    const at = rest[width]!.c === "" ? width - 1 : width
    // Where no row can hold one, a mark stands in for it.
    rows.push(at > 0 ? rest.slice(0, at) : [{ ...rest[0]!, c: "…" }])
    rest = rest.slice(at || 2)
  }
  return [...rows, rest]
}

export function wrap(text: string, room: number, ink: Ink = {}): Line[] {
  const width = Math.max(1, room)
  const out: Line[] = []
  for (const paragraph of text.split("\n")) {
    let row: Line = []
    for (const word of paragraph.split(/(?<=\s)/)) {
      const pieces = chop(line(word, ink), width)
      const last = pieces.pop()!
      if (row.length > 0 && row.length + line(word.trimEnd()).length > width) {
        out.push(row)
        row = []
      }
      out.push(...pieces)
      row = [...row, ...last]
    }
    out.push(row)
  }
  return out.map((row) => clip(row, width))
}

/** Uppercase with air between the letters, as the site sets its labels. */
export const label = (text: string, ink: Ink = {}): Line => line(text.toUpperCase().split("").join(" "), ink)
