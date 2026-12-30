// The Heretek sigil, 40 pixels wide, two pixels to a cell. Made from
// frontend/public/logo.png in Heretek-AI/ProxmoxVE. A dot is empty; a letter indexes the palette.

// biome-ignore format: a picture
const PALETTE = "fdfffcf4e1cdd3d0c393c6c2c0a2919c998e7b93883e949fb479628e76657f7f777a7364677a68686f6041777fb05a48935a5086615385513c716454755a477450455c64635d604e5b554a5e4d43475b694a4e5730586196462d7947398c3a2e773631674639683c31683625692a1c51424f57433c54403055353a56331f53261a41424f413d312f3d632d3a344031283c2b252a2e353625283d2314371b132723231d1f211f1819260e0d0d0d0d000403000000".match(/.{6}/g)!.map((hex) => parseInt(hex, 16))
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

// biome-ignore format: a picture
const ROWS = [
  ".......................D................",
  "......................DD................",
  "......................HD................",
  "....................KhOT................",
  "...................ObOOV................",
  "..................aHHWOj................",
  ".................aOHDHcJ................",
  "................ccOHDHcG................",
  "...............wRctOOHau................",
  "..............i3nIata0.3................",
  ".........K..LXb2vfEc14..................",
  ".........FTYvYauzqRJu...................",
  ".........KbZjoGxvjUVJ...................",
  ".........Wrzgtt5dSUQIVzSB...............",
  ".........vddaOt.feYSSepREC.Q..FF........",
  "........UglHOtr4YenQPddIUJ.z.Tn.........",
  ".......NYSOOtaz.3LmediPeI.T.Cp..........",
  "......FWHMGOts40.3RdehqqIq.Qdv..........",
  "......THHMGMXq4kpzxTdeiqj..n0...........",
  ".....jaOOGkW3zeqSimRPhedQ4g..RC.........",
  "...UjpvOaMk4zhReSizxIhxPi00VIvI.........",
  "..ZsuscHHT0zURJRZUqxJdPQxyVhpVz.........",
  ".asOHHcOHx0eJJJYZRSXXQ.oxPZjUqU.........",
  "OuucttaOr5nULLKKMTTYlJlW5IpzwzQJ.K.L....",
  ".cxcOcObM1nRJLKGYYNloRl.efsqqfInmXNN....",
  ".xrcaGHOWLyVTTGKXsNTRCW1PVsvkffJmmY1....",
  "..2nxtDHGHZohTNNXWlIDEKNXVPgkfkGJiJLE...",
  "....zklWttpdZiYGloRAFTlsxv3gjjiSjUmm....",
  "....3qoOOtsoPQlWolCAVsZXNNZ1jhRdffUmG...",
  "...1..oattttoIIQoKFKeXXMMMNX3znSddZSF...",
  "...u.5uca2xxxiS3XGWlgYNYMMNNZ0wUfdZekS..",
  ".......xc2xvje1.uyYlZYMMXXNsd0.3ZniePiE.",
  "...b....vz24xns2.yLsMNNNLLmjdk43mejjSi0j",
  ".......n0.0x4.1.hZElKMWNNhVggzmUemQdVje.",
  "........Jw00.01Ql1IlXGNTZRipj3RzIhee3Q..",
  ".........p..1v3g23shsMJRSSfq040.dSj42...",
  "...........sm..1w2zlmsUQjfqjwh0jSe..N...",
  "..........zIT3k2xxptdQwedjnQfS0jU0......",
  "..........pCs14zrr0rOjo0znRZShkVSz.5....",
  ".........zU.R1.1rt0ccYdnzhhpik0Ve.1x....",
  "........2v.h.vkyumepcHuFzskdkvi.........",
  ".........X....nV.y.SXcOtwvkfkne.........",
  "...............Xv..zixtl3kkSe.R....3....",
  "...................3pqtb3qqhv.J....1....",
  "....................zcur04vn.h.....l....",
  "...................0.xmr0pi2............",
  ".................3zw4.uV0...............",
  ".................hhZv4.s3v..............",
  "................JRmnnsqz0P..............",
  "................Rvinhhnqj...............",
  "................v0qeph5.................",
  "................o0j33...................",
  "................w.V3r...................",
  "................v0w.....................",
  "................np......................",
  "................p.......................",
]

export const SIGIL_WIDTH = ROWS[0]!.length
export const SIGIL_HEIGHT = ROWS.length

/** Colour of one pixel, or undefined where the sigil is empty. */
export function sigilAt(x: number, y: number): number | undefined {
  const letter = ROWS[y]?.[x]
  return letter && letter !== "." ? PALETTE[LETTERS.indexOf(letter)] : undefined
}
