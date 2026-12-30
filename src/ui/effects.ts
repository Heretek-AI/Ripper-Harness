// Every effect here means something. Metal is hot when it is new, rust covers
// what nobody has checked lately, blood marks what was proven, ash is what was dismissed.
//
// All of them are plain functions of time, so a frame can be drawn for any
// moment, and calm mode simply asks for the last one.
import type { Canvas } from "./canvas.ts"
import { clamp, HUE, type Line, line, mix, noise, type Rgb, ramp, speck } from "./ink.ts"
import { LETTER_HEIGHT, type Word } from "./letters.ts"
import { SIGIL_HEIGHT, SIGIL_WIDTH, sigilAt } from "./sigil.ts"

const smooth = (t: number) => clamp(t) ** 2 * (3 - 2 * clamp(t))

const steel = (x: number, y: number) =>
  mix(ramp([HUE.white, HUE.steel, HUE.ash, HUE.edge], y / (LETTER_HEIGHT - 1)), HUE.slate, 0.22 * speck(x, y >> 1, 3))

/** Pitted orange over dark scale, with a little of the sigil's green where it has gone furthest. */
const rust = (x: number, y: number, seed: number) => {
  const depth = noise(x / 2.1, y / 1.7, seed + 9)
  if (noise(x / 5, y / 3, seed + 31) > 0.68) return ramp([mix(HUE.verdigris, HUE.void, 0.55), HUE.verdigris], depth)
  return mix(
    ramp([HUE.gore, HUE.scale, HUE.rust, HUE.rust, HUE.brass], depth * 1.3 - 0.15),
    HUE.void,
    0.3 * speck(x, y, seed),
  )
}

/** Molten metal fills the mould, is quenched to steel, and starts to rust. Settles after about 3 seconds. */
export function forgeWord(canvas: Canvas, w: Word, left: number, top: number, ms: number, seed = 0): void {
  const level = LETTER_HEIGHT * (1 - smooth(ms / 950))
  const quench = clamp((ms - 950) / 450)
  const decay = 0.47 * smooth((ms - 1300) / 1500)
  for (const [x, y] of w.pixels) {
    const wave = Math.sin(x / 3 + ms / 90) * 0.7
    let color: Rgb
    if (quench <= 0 && y + 0.5 < level + wave) color = mix(HUE.rule, HUE.edge, speck(x, y, 1))
    else {
      const hot = ramp([HUE.white, HUE.molten, HUE.rust], (y - level) / 9 + 0.25 * noise(x / 3, y / 3 - ms / 160, 5))
      const cold = noise(x / 6, y / 4, seed) < decay ? rust(x, y, seed) : steel(x, y)
      const flash = quench > 0 && quench < 1 ? Math.sin(quench * Math.PI) * 0.6 : 0
      color = mix(mix(hot, cold, smooth(quench)), HUE.white, flash)
    }
    canvas.pixel(left + x, top + y, color)
  }
}

export type Metal = "blood" | "verdigris" | "brass"

/** A verdict: slammed in white-hot, cooling to its colour. */
export function stampWord(canvas: Canvas, w: Word, left: number, top: number, ms: number, metal: Metal): void {
  const heat = 1 - smooth(ms / 700)
  const shake = ms < 260 ? Math.round(Math.sin(ms / 14) * 2 * (1 - ms / 260)) : 0
  for (const [x, y] of w.pixels) {
    const grain = noise(x / 4, y / 3, 21)
    const cold =
      metal === "blood"
        ? ramp(
            [HUE.gore, HUE.blood, HUE.blood, mix(HUE.blood, HUE.white, 0.35)],
            1 - y / LETTER_HEIGHT + 0.5 * (grain - 0.5),
          )
        : metal === "verdigris"
          ? grain > 0.62
            ? rust(x, y, 4)
            : ramp(
                [mix(HUE.verdigris, HUE.white, 0.5), HUE.verdigris, mix(HUE.verdigris, HUE.void, 0.5)],
                y / LETTER_HEIGHT,
              )
          : speck(x, y, Math.floor(ms / 90) % 40) > 0.55 || ms > 3500
            ? mix(HUE.brass, HUE.void, 0.25 + 0.5 * grain)
            : HUE.rule
    canvas.pixel(left + x + shake, top + y, mix(cold, HUE.white, heat))
  }
  if (metal === "blood") drip(canvas, w, left, top, ms - 400, 7)
}

/** Blood runs from the undersides of letters, slows down and stays there. */
export function drip(canvas: Canvas, w: Word, left: number, top: number, ms: number, furthest: number): void {
  if (ms <= 0) return
  for (const [i, [x, y]] of w.hems.entries()) {
    const luck = speck(x, y, 77)
    if (luck > 0.17) continue
    const reach = 1 + Math.ceil(speck(i, 5, 8) * (furthest - 1))
    const length = reach * (1 - Math.exp(-Math.max(0, ms - speck(i, 9) * 900) / 900))
    for (let d = 1; d <= length + 0.5; d++)
      canvas.pixel(left + x, top + y + d, ramp([HUE.blood, HUE.gore, HUE.blood], d / Math.max(1, length)))
  }
}

/** The sigil burns outward from its rift. The rift itself never quite closes. */
export function sigil(canvas: Canvas, left: number, top: number, ms: number): void {
  const [cx, cy] = [SIGIL_WIDTH * 0.49, SIGIL_HEIGHT * 0.495]
  const front = smooth(ms / 1700) * 44
  for (let y = 0; y < SIGIL_HEIGHT; y++)
    for (let x = 0; x < SIGIL_WIDTH; x++) {
      const color = sigilAt(x, y)
      const far = Math.hypot(x - cx, (y - cy) * 0.86) + 5 * noise(x / 4, y / 4, 2)
      if (far > front + 3) continue
      if (color === undefined) {
        if (far > front && far < front + 2 && ms < 1500) canvas.pixel(left + x, top + y, mix(HUE.void, HUE.warp, 0.45))
        continue
      }
      const edge = clamp(1 - Math.abs(front - far) / 6) * (ms < 2300 ? 1 : 0)
      const along = Math.abs((x - cx) * 0.72 + (y - cy) * 0.69)
      const across = Math.abs((x - cx) * 0.69 - (y - cy) * 0.72)
      const rift = clamp(1 - along / 3 - across / 13) * (0.55 + 0.45 * Math.sin(ms / 420 + across / 2))
      canvas.pixel(left + x, top + y, mix(mix(color, ramp([HUE.warp, HUE.white], rift), rift * 0.8), HUE.warp, edge))
    }
}

/** Sparks rising over the whole screen while the forge is lit. */
export function embers(canvas: Canvas, ms: number, amount: number): void {
  for (let i = 0; i < amount; i++) {
    const life = (ms / (1500 + 1700 * speck(i, 1)) + speck(i, 2)) % 1
    const x = Math.floor(
      speck(i, 3 + Math.floor(ms / 3200 + speck(i, 2))) * canvas.width + Math.sin(ms / 400 + i) * 1.5,
    )
    const y = Math.floor((1 - life) * canvas.height)
    const cell = canvas.at(x, y)
    if (cell && cell.c === " ")
      canvas.put(x, y, [
        {
          c: life < 0.35 ? "•" : life < 0.7 ? "∙" : "·",
          fg: ramp([HUE.white, HUE.molten, HUE.rust, HUE.scale, HUE.void], life),
        },
      ])
  }
}

/** New text comes out of the fire white and cools to its colour, left to right. */
export function heated(content: Line, ms: number): Line {
  if (ms > 900) return content
  return content.map((glyph, i) => {
    const heat = 1 - clamp((ms - i * 4) / 600)
    if (ms < i * 4 - 40) return { ...glyph, c: glyph.c === "" ? "" : " " }
    return { ...glyph, fg: mix(glyph.fg ?? HUE.bone, ramp([HUE.rust, HUE.molten, HUE.white], heat), heat) }
  })
}

const CRUMBS = ["▓", "▒", "░", "·", " "]

/** Text that turns to ash. Gone after `last` ms. */
export function ashen(content: Line, ms: number, last = 1600): Line {
  return content.map((glyph, i) => {
    const t = clamp(ms / last) * 1.5 - 0.5 * speck(i, 4)
    if (t < 0.25 || glyph.c === " " || glyph.c === "")
      return { ...glyph, fg: mix(glyph.fg ?? HUE.bone, HUE.ash, t * 4) }
    return { c: CRUMBS[Math.min(4, Math.floor((t - 0.25) * 6))]!, fg: mix(HUE.ash, HUE.void, t) }
  })
}

const WORN = ["▆", "▅", "▄", "▃", "▂", "▁"]

/** A bar of steel, eaten thin from the right by as much as the claim has decayed. */
export function rustBar(width: number, corrosion: number, seed: number): Line {
  return Array.from({ length: width }, (_, x) => {
    const eaten =
      corrosion >= 1
        ? 0.7 + 0.3 * speck(x, seed)
        : clamp((x / width - (1 - corrosion)) * 4 + (speck(x, seed) - 0.5) * 0.9)
    if (corrosion <= 0 || eaten <= 0) return { c: "▆", fg: mix(HUE.steel, HUE.slate, 0.35 * speck(x, seed, 2)) }
    return { c: WORN[Math.floor(eaten * 5.99)]!, fg: ramp([HUE.brass, HUE.rust, HUE.scale], eaten) }
  })
}

const SPINNER = "⣾⣽⣻⢿⡿⣟⣯⣷"

export const spinner = (now: number, seed = 0): Line => [
  {
    c: SPINNER[Math.floor(now / 80 + seed * 3) % SPINNER.length]!,
    fg: ramp([HUE.rust, HUE.molten, HUE.white, HUE.molten, HUE.rust], (now / 1300 + seed / 7) % 1),
  },
]

/** Black and yellow: read this before going on. */
export const hazard = (width: number, now: number): Line =>
  Array.from({ length: width }, (_, x) => ({ c: "▰", fg: (x + Math.floor(now / 240)) % 6 < 3 ? HUE.brass : HUE.rule }))

export const rule = (width: number, color: Rgb = HUE.rule): Line => line("─".repeat(Math.max(0, width)), { fg: color })
