import { expect, test } from "bun:test"
import { perform, player, T0 } from "../scripts/stage.ts"
import { plainLog } from "../src/plain.ts"
import { flush } from "../src/ui/canvas.ts"
import { line } from "../src/ui/ink.ts"
import { readKeys } from "../src/ui/terminal.ts"

test("every moment of a run can be drawn at every size", async () => {
  const { beats, end } = await perform(["/audit", "do sessions expire?"], T0)
  for (const [width, height] of [
    [128, 42],
    [80, 24],
    [44, 12],
    [20, 6],
  ] as const) {
    const play = player(beats, width, height)
    let last = ""
    for (let at = T0; at <= end; at += 900) {
      const { canvas } = play(at).frame
      expect(canvas.cells).toHaveLength(width * height)
      expect(canvas.cells.every((c) => c !== undefined && c.c !== undefined)).toBe(true)
      last = canvas.cells.map((c) => c.c).join("")
    }
    if (width === 128) expect(last).toContain("security review approved this module")
  }
})

test("an unchanged frame writes nothing", async () => {
  const { beats } = await perform(["/docs"], T0)
  const play = player(beats, 100, 30)
  const a = play(T0 + 60_000).frame.canvas
  const b = play(T0 + 60_000).frame.canvas
  expect(flush(a, undefined, "true").length).toBeGreaterThan(1000)
  expect(flush(b, a, "true")).toBe("")
})

test("nothing a model says can steer the terminal", () => {
  const hostile = "ok\x1b]0;owned\x07\x1b[2J\u009b31m\r\nfine"
  expect(
    line(hostile)
      .map((g) => g.c)
      .join(""),
  ).toBe("ok]0;owned[2J31mfine")
  const log: string[] = []
  plainLog((row) => log.push(row), false, false)({ type: "note", tone: "bad", text: hostile })
  expect(log).toEqual(["ok]0;owned[2J31m\nfine"])
})

test("keys survive being cut in half", () => {
  const first = readKeys("a\x1b[200~one\r\ntw")
  expect(first.keys).toEqual([{ type: "text", text: "a" }])
  const second = readKeys(`${first.rest}o\x1b[201~\x1b[A\x1b[<65;3;4M\x03`)
  expect(second.keys).toEqual([
    { type: "text", text: "one\ntwo" },
    { type: "key", name: "up" },
    { type: "wheel", by: 3 },
    { type: "key", name: "c", ctrl: true },
  ])
})
