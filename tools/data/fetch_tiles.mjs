// Downloads the OpenFreeMap (OpenMapTiles schema) z14 vector tiles covering the model → tiles.bin.gz
//
//   node tools/data/fetch_tiles.mjs [out-dir]
//
// The file is a gzipped run of records: x, y, byte length (uint32 LE each), then the tile's protobuf.
import { writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const BBOX = [-71.155, 42.2, -70.975, 42.445] // keep in step with process_common.py
const Z = 14
const out = process.argv[2] || '.'
const tx = (lon) => Math.floor(((lon + 180) / 360) * 2 ** Z)
const ty = (lat) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** Z)

const tilejson = await (await fetch('https://tiles.openfreemap.org/planet')).json()
const template = tilejson.tiles[0]
console.log('source', template)
const jobs = []
for (let x = tx(BBOX[0]); x <= tx(BBOX[2]); x++) for (let y = ty(BBOX[3]); y <= ty(BBOX[1]); y++) jobs.push([x, y])
const parts = []
let done = 0
async function worker() {
	for (let job; (job = jobs.pop()); ) {
		const [x, y] = job
		const url = template.replace('{z}', Z).replace('{x}', x).replace('{y}', y)
		let buf
		for (let attempt = 0; ; attempt++) {
			try {
				const res = await fetch(url)
				if (res.status === 204 || res.status === 404) buf = Buffer.alloc(0)
				else if (!res.ok) throw new Error(`HTTP ${res.status}`)
				else buf = Buffer.from(await res.arrayBuffer())
				break
			} catch (e) {
				if (attempt >= 4) throw new Error(`${url}: ${e.message}`)
				await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt))
			}
		}
		if (buf.length) {
			const head = Buffer.alloc(12)
			head.writeUInt32LE(x, 0)
			head.writeUInt32LE(y, 4)
			head.writeUInt32LE(buf.length, 8)
			parts.push([x, y, Buffer.concat([head, buf])])
		}
		if (++done % 25 === 0) console.log(done, 'tiles')
	}
}
await Promise.all(Array.from({ length: 6 }, worker))
parts.sort((a, b) => a[0] - b[0] || a[1] - b[1])
const raw = Buffer.concat(parts.map((p) => p[2]))
writeFileSync(`${out}/tiles.bin.gz`, gzipSync(raw))
writeFileSync(`${out}/tiles.source.txt`, template + '\n')
console.log(`${parts.length} tiles, ${(raw.length / 1e6).toFixed(1)} MB → ${out}/tiles.bin.gz`)
