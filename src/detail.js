// The detailed buildings' data file: written by tools/data/buildings_detail.mjs, read by the mesher worker.
// One gzipped file per map region (d_I_J.bin, next to I_J.bin), varints as in stage3.py:
//   blocks: u(count), then per block u(i) u(j) u(count) and its buildings, rings delta-coded in decimetres from the
//   block's corner. Per building: byte flags (F_ below), u(height dm), u(min height dm), and unless it is only an outline for
//   covering (flag 2): byte shape, u(roof height dm), byte wall material, byte roof material, [rgb wall], [rgb roof],
//   [u(direction degrees)], u(this index − group's first index), u(the group's id across the whole map, for picking
//   colours alike in every block); then u(rings) and the rings.
export const DQ = 10
export const F_PART = 1, F_COVER = 2, F_LEVELS = 4, F_ACROSS = 8, F_WALL = 16, F_ROOF = 32, F_DIR = 64, F_PLAIN = 128
class W {
	constructor() {
		this.b = []
	}
	u(v) {
		v = Math.max(0, Math.round(v))
		while (v >= 0x80) {
			this.b.push((v & 0x7f) | 0x80)
			v = Math.floor(v / 128)
		}
		this.b.push(v)
	}
	i(v) {
		v = Math.round(v)
		this.u(v < 0 ? -2 * v - 1 : 2 * v)
	}
	byte(v) {
		this.b.push(v & 255)
	}
}
/** Encode blocks [{ i, j, ox, oy, items: [{ f, cover }] }] → bytes (not yet gzipped). */
export function encode(blocks) {
	const w = new W()
	w.u(blocks.length)
	for (const { i, j, ox, oy, items } of blocks) {
		w.u(i)
		w.u(j)
		w.u(items.length)
		const cur = [0, 0]
		items.forEach(({ f, cover }, k) => {
			let fl = (f.isPart ? F_PART : 0) | (cover ? F_COVER : 0) | (f.levelsOnly ? F_LEVELS : 0)
			if (!cover) fl |= (f.across ? F_ACROSS : 0) | (f.wall ? F_WALL : 0) | (f.roof ? F_ROOF : 0) | (f.dir != null ? F_DIR : 0) | (f.plain ? F_PLAIN : 0)
			w.byte(fl)
			w.u(f.h * 10)
			w.u(f.mh * 10)
			if (!cover) {
				w.byte(f.shape)
				w.u(f.roofH * 10)
				w.byte(f.wallMat)
				w.byte(f.roofMat)
				if (f.wall) f.wall.forEach((v) => w.byte(v))
				if (f.roof) f.roof.forEach((v) => w.byte(v))
				if (f.dir != null) w.u(f.dir)
				w.u(Math.max(0, k - (f.groupK ?? k)))
				w.u(f.group ?? 0)
			}
			w.u(f.rings.length)
			for (const r of f.rings) {
				w.u(r.length)
				for (const [x, y] of r) {
					const qx = Math.round((x - ox) * DQ), qy = Math.round((y - oy) * DQ)
					w.i(qx - cur[0])
					w.i(qy - cur[1])
					cur[0] = qx
					cur[1] = qy
				}
			}
		})
	}
	return Uint8Array.from(w.b)
}
/** The inverse of encode(), for the mesher: blocks as Map "i_j" → [buildings], coordinates relative to the block. */
export function decode(u8) {
	let o = 0
	const u = () => {
		let v = 0, s = 1, b
		do {
			b = u8[o++]
			v += (b & 127) * s
			s *= 128
		} while (b & 128)
		return v
	}
	const i = () => {
		const v = u()
		return v % 2 ? -(v + 1) / 2 : v / 2
	}
	const byte = () => u8[o++]
	const out = new Map()
	const nb = u()
	for (let b = 0; b < nb; b++) {
		const bi = u(), bj = u(), n = u()
		const list = []
		const cur = [0, 0]
		for (let k = 0; k < n; k++) {
			const fl = byte()
			const f = { isPart: !!(fl & F_PART), cover: !!(fl & F_COVER), levelsOnly: !!(fl & F_LEVELS), across: !!(fl & F_ACROSS), h: u() / 10, mh: u() / 10 }
			if (!f.cover) {
				f.shape = byte()
				f.roofH = u() / 10
				f.wallMat = byte()
				f.roofMat = byte()
				f.wall = fl & F_WALL ? [byte(), byte(), byte()] : null
				f.roof = fl & F_ROOF ? [byte(), byte(), byte()] : null
				f.dir = fl & F_DIR ? u() : null
				f.plain = !!(fl & F_PLAIN)
				f.group = k - u()
				f.seed = u()
			}
			const nr = u()
			f.rings = []
			for (let r = 0; r < nr; r++) {
				const np = u(), ring = []
				for (let p = 0; p < np; p++) {
					cur[0] += i()
					cur[1] += i()
					ring.push([cur[0] / DQ, cur[1] / DQ])
				}
				f.rings.push(ring)
			}
			list.push(f)
		}
		out.set(`${bi}_${bj}`, list)
	}
	return out
}
