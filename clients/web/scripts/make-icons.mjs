// Generates public/icons/*.png with no dependencies (node >= 22 for zlib.crc32).
// Icon: blue rounded square, white chevron ("jump") and a dot below it.
import { deflateSync, crc32 } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, '..', 'public', 'icons')
mkdirSync(outDir, { recursive: true })

const BLUE = [37, 99, 235]
const WHITE = [255, 255, 255]

function segDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay
  const wx = px - ax, wy = py - ay
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)))
  const dx = px - (ax + t * vx), dy = py - (ay + t * vy)
  return Math.hypot(dx, dy)
}

// All shapes in a 512-unit design space.
function shade(x, y, maskable) {
  // background
  let inside
  if (maskable) inside = true
  else {
    const r = 112
    const cx = Math.min(Math.max(x, r), 512 - r)
    const cy = Math.min(Math.max(y, r), 512 - r)
    inside = Math.hypot(x - cx, y - cy) <= r
  }
  if (!inside) return null
  const s = maskable ? 0.8 : 1 // keep glyph inside the safe zone for maskable
  const cx = 256, cy = 256
  const P = (u, v) => [cx + (u - cx) * s, cy + (v - cy) * s]
  const [ax, ay] = P(144, 320), [bx, by] = P(256, 160), [qx, qy] = P(368, 320)
  const w = 24 * s
  if (segDist(x, y, ax, ay, bx, by) <= w || segDist(x, y, bx, by, qx, qy) <= w) return WHITE
  const [dx, dy] = P(256, 384)
  if (Math.hypot(x - dx, y - dy) <= 32 * s) return WHITE
  return BLUE
}

function render(size, maskable) {
  const SS = 4 // supersampling
  const rows = []
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4)
    row[0] = 0 // filter: none
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = ((x + (sx + 0.5) / SS) / size) * 512
          const v = ((y + (sy + 0.5) / SS) / size) * 512
          const c = shade(u, v, maskable)
          if (c) {
            r += c[0]; g += c[1]; b += c[2]; a += 255
          }
        }
      }
      const n = SS * SS
      const alpha = a / n
      const o = 1 + x * 4
      // un-premultiply against transparent
      const k = alpha > 0 ? 255 / a : 0
      row[o] = Math.round(r * k)
      row[o + 1] = Math.round(g * k)
      row[o + 2] = Math.round(b * k)
      row[o + 3] = Math.round(alpha)
    }
    rows.push(row)
  }
  return png(size, size, Buffer.concat(rows))
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td) >>> 0)
  return Buffer.concat([len, td, crc])
}

function png(w, h, raw) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

for (const [name, size, maskable] of [
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-512-maskable.png', 512, true],
]) {
  writeFileSync(join(outDir, name), render(size, maskable))
  console.log('wrote', join(outDir, name))
}
