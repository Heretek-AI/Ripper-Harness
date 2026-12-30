// Draws frames of the terminal UI as pictures. `bun scripts/shots.ts <dir> [film]`
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { Canvas } from "../src/ui/canvas.ts"
import { HUE } from "../src/ui/ink.ts"
import { perform, player, T0 } from "./stage.ts"

// Installed beside the browser on CI images and dev boxes, not a dependency of this package.
const { chromium } = require(process.env.PLAYWRIGHT ?? "playwright")
const [out = "shots", mode] = process.argv.slice(2)
const [W, H] = [128, 42]
const [CW, CH] = [9, 18]
await mkdir(out, { recursive: true })

const browser = await chromium.launch()
const open = async () => {
  const page = await browser.newPage({
    viewport: { width: W * CW, height: H * CH },
    deviceScaleFactor: mode === "film" ? 1 : 2,
  })
  await page.setContent(
    `<body style="margin:0;background:#0b0a09"><canvas id="c" style="display:block;width:${W * CW}px;height:${H * CH}px"></canvas></body>`,
  )
  await page.evaluate(
    ([w, h, cw, ch]: number[]) => {
      const canvas = document.getElementById("c") as HTMLCanvasElement
      const k = window.devicePixelRatio
      canvas.width = w! * cw! * k
      canvas.height = h! * ch! * k
      const g = canvas.getContext("2d")!
      g.scale(k, k)
      const css = (n: number) => `#${n.toString(16).padStart(6, "0")}`
      const shade: Record<string, number> = { "░": 0.28, "▒": 0.52, "▓": 0.78 }
      ;(window as never as { paint: unknown }).paint = (cells: [string, number, number, number][]) => {
        for (const [i, [c, fg, bg, bold]] of cells.entries()) {
          const x = (i % w!) * cw!
          const y = Math.floor(i / w!) * ch!
          g.fillStyle = css(bg)
          g.fillRect(x, y, cw!, ch!)
          g.fillStyle = css(fg)
          if (c === "█") g.fillRect(x, y, cw!, ch!)
          else if (c === "▀") g.fillRect(x, y, cw!, ch! / 2)
          else if (c === "▄") g.fillRect(x, y + ch! / 2, cw!, ch! / 2)
          else if (c in shade) {
            g.globalAlpha = shade[c]!
            g.fillRect(x, y, cw!, ch!)
            g.globalAlpha = 1
          } else if (c === "─" || c === "━") g.fillRect(x, y + ch! / 2 - (c === "━" ? 1 : 0.5), cw!, c === "━" ? 2 : 1)
          else if (c !== " " && c !== "") {
            g.font = `${bold ? "bold " : ""}14.5px "DejaVu Sans Mono", monospace`
            g.textBaseline = "middle"
            g.fillText(c, x, y + ch! / 2 + 0.5)
          }
        }
      }
    },
    [W, H, CW, CH],
  )
  return async (canvas: Canvas, name: string) => {
    await page.evaluate(
      (cells: unknown) => (window as never as { paint: (c: unknown) => void }).paint(cells),
      canvas.cells.map((c) => [c.c, c.fg ?? HUE.bone, c.bg ?? HUE.void, c.bold ? 1 : 0]),
    )
    await page.screenshot({ path: join(out, `${name}.png`) })
  }
}

const { beats, end } = await perform(["/audit"], T0 + 3600)
const play = player(beats, W, H)
if (mode === "film") {
  // Drawn in order, then photographed on four pages at once.
  const film: Canvas[] = []
  for (let at = T0; at < end + 1500; at += 100) film.push(play(at).frame.canvas)
  const roll = film.entries()
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      const shoot = await open()
      for (const [n, canvas] of roll) await shoot(canvas, String(n).padStart(4, "0"))
    }),
  )
  console.log(`${film.length} frames`)
} else {
  const shoot = await open()
  const wanted = (process.env.AT ?? "").split(",").filter(Boolean).map(Number)
  const moments = wanted.length > 0 ? wanted : [500, 1300, 3500, 9000, 14000, 20000, 26000, end - T0 + 3000]
  for (const ms of moments) await shoot(play(T0 + ms).frame.canvas, String(ms).padStart(6, "0"))
  console.log(`end at ${end - T0}`)
}
await browser.close()
