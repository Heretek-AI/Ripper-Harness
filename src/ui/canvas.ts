// A grid of cells, and the shortest string of escapes that turns one into the next.
import { type Glyph, HUE, type Line, type Rgb } from "./ink.ts"

export class Canvas {
  readonly cells: Glyph[]
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.cells = Array.from({ length: width * height }, () => ({ c: " " }))
  }

  put(x: number, y: number, content: Line): void {
    if (y < 0 || y >= this.height) return
    for (const [i, glyph] of content.entries()) {
      const at = x + i
      if (at < 0 || at >= this.width) continue
      const under = this.cells[y * this.width + at]!
      this.cells[y * this.width + at] = { ...glyph, bg: glyph.bg ?? under.bg }
    }
  }

  at(x: number, y: number): Glyph | undefined {
    return x < 0 || y < 0 || x >= this.width || y >= this.height ? undefined : this.cells[y * this.width + x]
  }

  fill(x: number, y: number, width: number, height: number, bg: Rgb): void {
    for (let row = y; row < y + height; row++)
      this.put(
        x,
        row,
        Array.from({ length: width }, () => ({ c: " ", bg })),
      )
  }

  /** Two square pixels per cell. An undefined pixel lets what is underneath show. */
  pixel(x: number, y: number, color: Rgb): void {
    const cell = this.at(x, y >> 1)
    if (!cell) return
    const [top, bottom] = cell.c === "▀" ? [cell.fg, cell.bg] : cell.c === "▄" ? [cell.bg, cell.fg] : [cell.bg, cell.bg]
    const next =
      (y & 1) === 0 ? { c: "▀", fg: color, bg: bottom ?? HUE.void } : { c: "▀", fg: top ?? HUE.void, bg: color }
    this.cells[(y >> 1) * this.width + x] = next
  }
}

export type Depth = "true" | "256" | "none"

export function depthOf(env: Record<string, string | undefined>): Depth {
  if (env.NO_COLOR) return "none"
  if (
    /truecolor|24bit/i.test(env.COLORTERM ?? "") ||
    /kitty|ghostty|alacritty|direct|wezterm/i.test(`${env.TERM} ${env.TERM_PROGRAM}`)
  )
    return "true"
  return /256/.test(env.TERM ?? "") || env.TMUX ? "256" : "true"
}

function code(rgb: Rgb, layer: 38 | 48, depth: Depth): string {
  const [r, g, b] = [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255]
  if (depth === "true") return `${layer};2;${r};${g};${b}`
  const step = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40))
  // Near-greys read better on the grey ramp than on the colour cube.
  if (Math.max(r, g, b) - Math.min(r, g, b) < 14) {
    const grey = Math.round(((r + g + b) / 3 - 8) / 10)
    return `${layer};5;${grey < 0 ? 16 : grey > 23 ? 231 : 232 + grey}`
  }
  return `${layer};5;${16 + 36 * step(r) + 6 * step(g) + step(b)}`
}

export function flush(next: Canvas, previous: Canvas | undefined, depth: Depth, background: Rgb = HUE.void): string {
  const same = previous && previous.width === next.width && previous.height === next.height ? previous : undefined
  let out = same ? "" : "\x1b[2J"
  let pen = ""
  for (let y = 0; y < next.height; y++) {
    let at = -1
    for (let x = 0; x < next.width; x++) {
      const cell = next.cells[y * next.width + x]!
      const old = same?.cells[y * next.width + x]
      if (old && old.c === cell.c && old.fg === cell.fg && old.bg === cell.bg && old.bold === cell.bold) continue
      if (cell.c === "") continue
      if (at !== x) out += `\x1b[${y + 1};${x + 1}H`
      const ink =
        depth === "none"
          ? `\x1b[0${cell.bold ? ";1" : ""}m`
          : `\x1b[0${cell.bold ? ";1" : ""};${code(cell.fg ?? HUE.bone, 38, depth)};${code(cell.bg ?? background, 48, depth)}m`
      if (ink !== pen) out += pen = ink
      out += cell.c
      at = next.cells[y * next.width + x + 1]?.c === "" ? x + 2 : x + 1
    }
  }
  return out
}
