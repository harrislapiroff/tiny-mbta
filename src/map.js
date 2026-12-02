// The static map: block geometry (meshed in workers) rendered once into cached tiles, composited every frame.
import { program, buffer } from './gl.js'
import { SUN, GROUND_CLASSES, GROUND_STYLE, LINE_CLASSES, LINE_STYLE, LINE_MARKING, LAND, hex } from './config.js'
import * as SH from './shaders.js'
import { footprint, planeBounds, depth, ground, apply, IDENTITY } from './camera.js'

const TILE = 512
const LINE_STRIDE = 44 // bytes per line segment instance: see LINE_FLOATS in mesher.worker.js
export const DEPTH_MIN = -10500, DEPTH_MAX = 10500 // world depth range (metres along the view ray)
const DMID = (DEPTH_MIN + DEPTH_MAX) / 2, DHALF = (DEPTH_MAX - DEPTH_MIN) / 2

export function levelFor(ppmDevice) {
	return Math.max(-6, Math.min(4, Math.ceil(Math.log2(ppmDevice) - 0.08)))
}
export const tileSize = (L) => TILE / 2 ** L

export class MapRenderer {
	constructor(gl, base) {
		this.gl = gl
		this.base = base
		this.blocks = new Map() // "i_j" -> meta
		this.regions = new Map()
		this.meshes = new Map() // "i_j:lod" -> {state, gpu, bytes, used}
		this.tiles = new Map()
		this.frame = 0
		this.onChange = () => {}
		this.loaded = 0
		this.stats = { tilesRendered: 0 }
		this.mobile = matchMedia('(pointer: coarse)').matches
		this.meshBudget = this.mobile ? 170e6 : 420e6
		this.tileBudget = this.mobile ? 64 : 120
		this.initGL()
	}

	async load() {
		const idx = await (await fetch(this.base + 'map/index.json')).json()
		this.meta = idx
		const [X0, Y0, X1, Y1] = idx.bounds
		this.bounds = { X0, Y0, X1, Y1 }
		for (const b of idx.blocks) {
			const key = `${b.i}_${b.j}`
			this.blocks.set(key, { ...b, key, region: b.r })
			if (!this.regions.has(b.r)) this.regions.set(b.r, { name: b.r, state: 'idle', keys: [], bb: [...b.bb] })
			const r = this.regions.get(b.r)
			r.keys.push(key)
			if (b.d) r.detail = true
			r.bb = [Math.min(r.bb[0], b.bb[0]), Math.min(r.bb[1], b.bb[1]), Math.max(r.bb[2], b.bb[2]), Math.max(r.bb[3], b.bb[3]), Math.max(r.bb[4], b.bb[4])]
		}
		const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1))
		this.workers = []
		for (let i = 0; i < n; i++) {
			const w = new Worker(new URL('./mesher.worker.js', import.meta.url), { type: 'module' })
			w.onmessage = (e) => this.onWorker(e.data)
			w.onerror = (e) => console.error('worker', e)
			w.pending = 0
			this.workers.push(w)
		}
		let wi = 0
		for (const r of this.regions.values()) r.worker = this.workers[wi++ % n]
	}

	// Fetch regions nearest the given ground point first, a few at a time.
	pumpRegions(cx, cy) {
		if (this.loaded === this.regions.size) return
		const now = performance.now()
		const active = [...this.regions.values()].filter((r) => r.state === 'loading').length
		if (active >= 6) return
		const idle = [...this.regions.values()].filter((r) => r.state === 'idle' && !(r.retryAt > now))
		if (!idle.length) return
		const d = (r) => Math.hypot((r.bb[0] + r.bb[2]) / 2 - cx, (r.bb[1] + r.bb[3]) / 2 - cy)
		idle.sort((a, b) => (a.priority ? -1 : 0) - (b.priority ? -1 : 0) || d(a) - d(b))
		for (const r of idle.slice(0, 6 - active)) this.fetchRegion(r)
	}
	fetchRegion(r) {
		r.state = 'loading'
		const get = (name) =>
			fetch(this.base + `map/${name}.bin`).then((res) => {
				if (!res.ok) throw new Error(res.status)
				return res.arrayBuffer()
			})
		// the detailed buildings (OSM building parts) come in a file of their own beside the region's
		// (optional: without it the region still loads, with plain buildings)
		const detail = r.detail ? get(`d_${r.name}`).catch((e) => (console.warn('detail', r.name, e), null)) : null
		Promise.all([get(r.name), detail])
			.then(([buf, dbuf]) => {
				r.worker.postMessage({ type: 'region', id: r.name, buf, dbuf }, dbuf ? [buf, dbuf] : [buf])
			})
			.catch((e) => {
				// back off, so a missing file or a dropped connection isn't retried every frame
				r.fails = (r.fails || 0) + 1
				r.retryAt = performance.now() + Math.min(60000, 1000 * 2 ** r.fails)
				console.warn('region', r.name, e)
				r.state = 'idle'
			})
	}
	onWorker(m) {
		if (m.type === 'region') {
			const r = this.regions.get(m.id)
			r.state = 'ready'
			this.loaded++
			this.invalidate(r.bb)
			this.onChange()
		} else if (m.type === 'mesh') {
			const k = `${m.key}:${m.lod}`
			const rec = this.meshes.get(k)
			if (!rec) return
			this.upload(rec, m.r)
			rec.state = 'ready'
			this.onChange()
		} else if (m.type === 'error') console.error(m.error)
	}
	allLoaded() {
		for (const r of this.regions.values()) if (r.state !== 'ready') return false
		return true
	}

	mesh(key, lod) {
		const k = `${key}:${lod}`
		let rec = this.meshes.get(k)
		const blk = this.blocks.get(key)
		const region = this.regions.get(blk.region)
		if (!rec) {
			if (region.state !== 'ready') {
				region.priority = true
				return null
			}
			rec = { k, key, lod, state: 'pending', used: this.frame, bytes: 0 }
			this.meshes.set(k, rec)
			region.worker.postMessage({ type: 'mesh', key, lod })
		}
		rec.used = this.frame
		return rec
	}

	// ------------------------------------------------------------------ GL
	initGL() {
		const gl = this.gl
		this.P = {
			ground: program(gl, SH.GROUND_VS, SH.GROUND_FS, 'ground'),
			line: program(gl, SH.LINE_VS, SH.LINE_FS, 'line'),
			mesh: program(gl, SH.MESH_VS, SH.MESH_FS, 'mesh'),
			tree: program(gl, SH.TREE_VS, SH.TREE_FS, 'tree'),
			glow: program(gl, SH.GLOW_VS, SH.GLOW_FS, 'glow'),
			comp: program(gl, SH.COMP_VS, SH.COMP_FS, 'comp'),
		}
		this.cornerBuf = buffer(gl, new Float32Array([0, -1, 1, -1, 0, 1, 1, 1]))
		this.quadBuf = buffer(gl, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]))
		// line style tables
		this.lineStyle = new Float32Array(24 * 4)
		this.lineFill = new Float32Array(24 * 3)
		this.lineCase = new Float32Array(24 * 3)
		this.lineMark = new Float32Array(24)
		LINE_CLASSES.forEach((n, i) => {
			const s = LINE_STYLE[n]
			const minPx = s[4] === 0 || s[4] === 1 ? (s[5] >= 5 ? 1.3 : 0.7) : s[4] === 2 ? 0.8 : 0
			this.lineStyle.set([s[0], s[2], s[4], minPx], i * 4)
			this.lineFill.set(hex(s[3]), i * 3)
			this.lineCase.set(hex(s[1]), i * 3)
			this.lineMark[i] = LINE_MARKING[n] || 0
		})
		this.lineOrder = LINE_CLASSES.map((n, i) => [i, LINE_STYLE[n][5]]).sort((a, b) => a[1] - b[1]).map((x) => x[0])
		this.groundCol = GROUND_CLASSES.map((c) => hex(GROUND_STYLE[c][0]))
		this.groundNoise = GROUND_CLASSES.map((c) => GROUND_STYLE[c][1])
		this.groundKind = GROUND_CLASSES.map((c) => ({ water: 1, pool: 1, pitch: 2, wood: 3, grass: 4 })[c] || 0)
		this.gColorArr = new Float32Array(26 * 3)
		this.gStyleArr = new Float32Array(26 * 2)
		GROUND_CLASSES.forEach((c, i) => {
			this.gColorArr.set(this.groundCol[i], i * 3)
			this.gStyleArr.set([this.groundNoise[i], this.groundKind[i]], i * 2)
		})
		this.land = hex(LAND)

		// shared MSAA target
		const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES))
		this.samples = samples
		const rb = (fmt) => {
			const r = gl.createRenderbuffer()
			gl.bindRenderbuffer(gl.RENDERBUFFER, r)
			gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, fmt, TILE, TILE)
			return r
		}
		this.msFbo = gl.createFramebuffer()
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.msFbo)
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb(gl.RGBA8))
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.RENDERBUFFER, rb(gl.R8))
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb(gl.DEPTH_COMPONENT24))
		gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
		this.resolveFbo = gl.createFramebuffer()
		// shadow map: depth packed into RGBA8 (portable, filtered by hand)
		this.SHADOW = this.mobile ? 1536 : 2048
		this.shadowTex = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, this.shadowTex)
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, this.SHADOW, this.SHADOW)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
		const sdepth = gl.createRenderbuffer()
		gl.bindRenderbuffer(gl.RENDERBUFFER, sdepth)
		gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.SHADOW, this.SHADOW)
		this.shadowFbo = gl.createFramebuffer()
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.shadowTex, 0)
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, sdepth)
		gl.drawBuffers([gl.COLOR_ATTACHMENT0])
		this.noShadow = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, this.noShadow)
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1)
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]))
		gl.bindFramebuffer(gl.FRAMEBUFFER, null)

		// composite VAO
		this.compVao = gl.createVertexArray()
		gl.bindVertexArray(this.compVao)
		gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf)
		gl.enableVertexAttribArray(this.P.comp.a.aCorner)
		gl.vertexAttribPointer(this.P.comp.a.aCorner, 2, gl.FLOAT, false, 0, 0)
		gl.bindVertexArray(null)
	}

	upload(rec, r) {
		const gl = this.gl
		const P = this.P
		const g = {}
		let bytes = 0
		// ground
		g.ground = gl.createVertexArray()
		gl.bindVertexArray(g.ground)
		g.gvb = buffer(gl, r.ground.verts)
		gl.enableVertexAttribArray(P.ground.a.aPos)
		gl.vertexAttribPointer(P.ground.a.aPos, 3, gl.FLOAT, false, 0, 0)
		g.gib = buffer(gl, r.ground.idx, gl.ELEMENT_ARRAY_BUFFER)
		g.granges = r.ground.ranges
		bytes += r.ground.verts.byteLength + r.ground.idx.byteLength
		// lines
		g.lines = gl.createVertexArray()
		gl.bindVertexArray(g.lines)
		gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuf)
		const a = P.line.a
		gl.enableVertexAttribArray(a.aCorner)
		gl.vertexAttribPointer(a.aCorner, 2, gl.FLOAT, false, 0, 0)
		gl.vertexAttribDivisor(a.aCorner, 0)
		g.lvb = buffer(gl, r.lines.inst)
		const L = [
			[a.iA, 3, 0],
			[a.iB, 3, 12],
			[a.iD0, 1, 24],
			[a.iCls, 1, 28],
			[a.iJ, 3, 32],
		]
		for (const [loc, n, off] of L) {
			if (loc === undefined) continue
			gl.enableVertexAttribArray(loc)
			gl.vertexAttribPointer(loc, n, gl.FLOAT, false, LINE_STRIDE, off)
			gl.vertexAttribDivisor(loc, 1)
		}
		g.lranges = r.lines.ranges
		g.mranges = r.mranges
		g.tranges = r.tranges
		bytes += r.lines.inst.byteLength
		// mesh
		g.nMesh = r.mesh.idx.length
		if (g.nMesh) {
			g.mesh = gl.createVertexArray()
			gl.bindVertexArray(g.mesh)
			g.mvb = buffer(gl, r.mesh.vbuf)
			const m = P.mesh.a
			gl.enableVertexAttribArray(m.aPos)
			gl.vertexAttribPointer(m.aPos, 3, gl.FLOAT, false, 24, 0)
			gl.enableVertexAttribArray(m.aNrm)
			gl.vertexAttribPointer(m.aNrm, 4, gl.BYTE, true, 24, 12)
			gl.enableVertexAttribArray(m.aCol)
			gl.vertexAttribPointer(m.aCol, 4, gl.UNSIGNED_BYTE, true, 24, 16)
			gl.enableVertexAttribArray(m.aUV)
			gl.vertexAttribPointer(m.aUV, 2, gl.SHORT, false, 24, 20)
			g.mib = buffer(gl, r.mesh.idx, gl.ELEMENT_ARRAY_BUFFER)
			bytes += r.mesh.vbuf.byteLength + r.mesh.idx.byteLength
		}
		// trees
		g.nTrees = r.trees.length / 4
		if (g.nTrees) {
			g.trees = gl.createVertexArray()
			gl.bindVertexArray(g.trees)
			g.tvb = buffer(gl, r.trees)
			gl.enableVertexAttribArray(P.tree.a.iTree)
			gl.vertexAttribPointer(P.tree.a.iTree, 4, gl.FLOAT, false, 0, 0)
			bytes += r.trees.byteLength
		}
		g.nGlow = r.glows.length / 4
		if (g.nGlow) {
			g.glows = gl.createVertexArray()
			gl.bindVertexArray(g.glows)
			g.glb = buffer(gl, r.glows)
			gl.enableVertexAttribArray(P.glow.a.iGlow)
			gl.vertexAttribPointer(P.glow.a.iGlow, 4, gl.FLOAT, false, 0, 0)
		}
		gl.bindVertexArray(null)
		rec.gpu = g
		rec.bytes = bytes
	}
	freeMesh(rec) {
		const gl = this.gl
		const g = rec.gpu
		if (g) {
			for (const k of ['ground', 'lines', 'mesh', 'trees', 'glows']) if (g[k]) gl.deleteVertexArray(g[k])
			for (const k of ['gvb', 'gib', 'lvb', 'mvb', 'mib', 'tvb', 'glb']) if (g[k]) gl.deleteBuffer(g[k])
		}
		this.meshes.delete(rec.k)
	}
	evictMeshes() {
		let total = 0
		const lod1 = []
		for (const r of this.meshes.values()) {
			total += r.bytes
			if (r.lod === 1 && r.state === 'ready') lod1.push(r)
		}
		if (total < this.meshBudget) return
		lod1.sort((a, b) => a.used - b.used)
		for (const r of lod1) {
			if (total < this.meshBudget * 0.85 || r.used >= this.frame - 2) break
			total -= r.bytes
			this.freeMesh(r)
		}
	}

	// ------------------------------------------------------------------ tiles
	// Tiles are cut from the plane of one camera; each camera keeps its own.
	tileKey(cam, L, i, j) {
		return `${cam.key}/${L}/${i}/${j}`
	}
	// Blocks whose geometry may show in (or shadow) a tile, and the patch of ground it shows.
	blocksFor(cam, L, i, j) {
		const T = tileSize(L)
		const u0 = i * T, u1 = u0 + T, v0 = j * T, v1 = v0 + T
		const near = footprint(cam, u0, u1, v0, v1, 300)
		let zmax = 0
		for (const b of this.blocks.values()) {
			const bb = b.bb
			if (bb[2] < near.x0 || bb[0] > near.x1 || bb[3] < near.y0 || bb[1] > near.y1) continue
			zmax = Math.max(zmax, bb[4])
		}
		const fp = footprint(cam, u0, u1, v0, v1, zmax + 2)
		const sh = L >= -3 ? Math.min(380, zmax / Math.tan(Math.asin(SUN[2]))) : 0
		const out = []
		for (const b of this.blocks.values()) {
			const bb = b.bb
			if (bb[2] < fp.x0 - sh - 30 || bb[0] > fp.x1 + sh + 30 || bb[3] < fp.y0 - sh - 30 || bb[1] > fp.y1 + sh + 30) continue
			out.push(b)
		}
		return { blocks: out, u0, u1, v0, v1, fp, zmax, sh, T }
	}

	// Render one tile into the cache. Returns false if it must wait for geometry.
	renderTile(cam, L, i, j) {
		const gl = this.gl
		const lod = L >= 0 ? 1 : 0
		const info = this.blocksFor(cam, L, i, j)
		const { u0, u1, v0, v1, fp, zmax, sh, T } = info
		const ready = []
		let waiting = false, incomplete = false
		for (const b of info.blocks) {
			const region = this.regions.get(b.region)
			if (region.state !== 'ready') {
				incomplete = true
				region.priority = true
				continue
			}
			const m = this.mesh(b.key, lod)
			if (!m || m.state !== 'ready') {
				waiting = true
				continue
			}
			ready.push([b, m])
		}
		if (waiting) return false
		if (ready.length === 0 && incomplete) return false
		const key = this.tileKey(cam, L, i, j)
		let tile = this.tiles.get(key)
		if (!tile) {
			tile = this.allocTile(key, L, i, j)
			this.tiles.set(key, tile)
		}
		tile.fp = fp
		tile.incomplete = incomplete
		tile.stale = false
		tile.used = this.frame

		this.region = { ...fp, sh }
		// reference point: the ground at the tile's centre
		const Ru = (u0 + u1) / 2, Rv = (v0 + v1) / 2
		const ref = [...ground(cam, Ru, Rv), 0]
		this.cam = cam
		const ppm = TILE / T
		// ---- shadow pass
		const shadowOn = L >= -3 && !/shadows=0/.test(location.search)
		let lightMat = null
		let shadowPpm = 1
		if (shadowOn) {
			// light basis
			const lz = SUN
			let lx = [-lz[1], lz[0], 0]
			const ll = Math.hypot(lx[0], lx[1])
			lx = [lx[0] / ll, lx[1] / ll, 0]
			const ly = [lz[1] * lx[2] - lz[2] * lx[1], lz[2] * lx[0] - lz[0] * lx[2], lz[0] * lx[1] - lz[1] * lx[0]]
			let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity
			for (const [x, y] of fp.corners)
					for (const z of [0, Math.min(zmax, 60)]) {
						const p = [x - ref[0], y - ref[1], z]
						const a = p[0] * lx[0] + p[1] * lx[1] + p[2] * lx[2]
						const b2 = p[0] * ly[0] + p[1] * ly[1] + p[2] * ly[2]
						mnx = Math.min(mnx, a); mxx = Math.max(mxx, a); mny = Math.min(mny, b2); mxy = Math.max(mxy, b2)
					}
			const pad = 4
			mnx -= pad; mxx += pad; mny -= pad; mxy += pad
			const zr = 900
			const sx = 2 / (mxx - mnx), sy = 2 / (mxy - mny), sz = -1 / zr
			const cx = (mxx + mnx) / 2, cy = (mxy + mny) / 2
			// clip = S * (R * p - c); depth: along -lz (towards ground) mapped to [-1,1] over ±zr
			lightMat = new Float32Array([
				lx[0] * sx, ly[0] * sy, lz[0] * sz, 0,
				lx[1] * sx, ly[1] * sy, lz[1] * sz, 0,
				lx[2] * sx, ly[2] * sy, lz[2] * sz, 0,
				-cx * sx, -cy * sy, 0, 1,
			])
			shadowPpm = (this.SHADOW / Math.max(mxx - mnx, mxy - mny))
			this.shadowPpm = shadowPpm
			gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo)
			gl.viewport(0, 0, this.SHADOW, this.SHADOW)
			gl.clearBufferfv(gl.COLOR, 0, [1, 1, 1, 1])
			gl.clearBufferfv(gl.DEPTH, 0, [1])
			gl.enable(gl.DEPTH_TEST)
			gl.depthFunc(gl.LEQUAL)
			gl.depthMask(true)
			gl.disable(gl.BLEND)
			gl.disable(gl.CULL_FACE)
			this.drawScene(ready, ref, L, lightMat, 'shadow', ppm, shadowPpm)
			gl.disable(gl.POLYGON_OFFSET_FILL)
		}
		// ---- main pass
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.msFbo)
		gl.viewport(0, 0, TILE, TILE)
		gl.clearBufferfv(gl.COLOR, 0, [this.land[0] * 1.0, this.land[1] * 1.0, this.land[2] * 1.0, 1])
		gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0])
		gl.clearBufferfv(gl.DEPTH, 0, [1])
		this.drawScene(ready, ref, L, lightMat || new Float32Array(16), 'main', ppm, shadowPpm, shadowOn)

		// ---- resolve into the tile's textures
		gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msFbo)
		gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.resolveFbo)
		gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tile.color, 0)
		gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0)
		gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, null, 0)
		gl.readBuffer(gl.COLOR_ATTACHMENT0)
		gl.drawBuffers([gl.COLOR_ATTACHMENT0])
		gl.blitFramebuffer(0, 0, TILE, TILE, 0, 0, TILE, TILE, gl.COLOR_BUFFER_BIT, gl.NEAREST)
		gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tile.emit, 0)
		gl.readBuffer(gl.COLOR_ATTACHMENT1)
		gl.blitFramebuffer(0, 0, TILE, TILE, 0, 0, TILE, TILE, gl.COLOR_BUFFER_BIT, gl.NEAREST)
		if (tile.depth) {
			gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0)
			gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, tile.depth, 0)
			gl.drawBuffers([gl.NONE])
			gl.blitFramebuffer(0, 0, TILE, TILE, 0, 0, TILE, TILE, gl.DEPTH_BUFFER_BIT, gl.NEAREST)
			gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, null, 0)
		}
		gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
		gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
		gl.bindTexture(gl.TEXTURE_2D, tile.color)
		gl.generateMipmap(gl.TEXTURE_2D)
		this.stats.tilesRendered++
		return true
	}

	allocTile(key, L, i, j) {
		const gl = this.gl
		const tex = (fmt, levels, filter) => {
			const t = gl.createTexture()
			gl.bindTexture(gl.TEXTURE_2D, t)
			gl.texStorage2D(gl.TEXTURE_2D, levels, fmt, TILE, TILE)
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter === gl.NEAREST ? gl.NEAREST : gl.LINEAR)
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
			return t
		}
		return {
			key, L, i, j,
			color: tex(gl.RGBA8, 10, gl.LINEAR_MIPMAP_LINEAR),
			emit: tex(gl.R8, 1, gl.LINEAR),
			depth: L >= 0 ? tex(gl.DEPTH_COMPONENT24, 1, gl.NEAREST) : null,
			used: this.frame,
		}
	}
	freeTile(t) {
		const gl = this.gl
		gl.deleteTexture(t.color)
		gl.deleteTexture(t.emit)
		if (t.depth) gl.deleteTexture(t.depth)
		this.tiles.delete(t.key)
	}
	evictTiles() {
		if (this.tiles.size <= this.tileBudget) return
		const list = [...this.tiles.values()].sort((a, b) => a.used - b.used)
		for (const t of list) {
			if (this.tiles.size <= this.tileBudget * 0.9 || t.used >= this.frame - 1) break
			this.freeTile(t)
		}
	}
	invalidate(bb) {
		for (const t of this.tiles.values()) {
			if (!t.incomplete) continue
			const f = t.fp
			if (bb[2] < f.x0 - 400 || bb[0] > f.x1 + 400 || bb[3] < f.y0 - 400 || bb[1] > f.y1 + 400) continue
			t.stale = true
		}
	}

	// Draw the scene for one tile (or its shadow map).
	drawScene(ready, ref, L, lightMat, pass, ppm, shadowPpm, shadowOn = false) {
		const gl = this.gl
		const P = this.P
		const T = tileSize(L)
		const shadow = pass === 'shadow'
		const projX = 2 / T
		const cam = this.cam
		const setCommon = (prog, b) => {
			const u = prog.u
			gl.uniform3f(u.uBlock, b.ox - ref[0], b.oy - ref[1], 0)
			gl.uniform3f(u.uProj, projX, projX, 1 / DHALF)
			gl.uniform4fv(u.uCam, cam.u4)
			gl.uniform1f(u.uDepthOff, depth(cam, ref[0], ref[1], 0) - DMID)
			gl.uniform2f(u.uCenter, 0, 0)
			gl.uniform3f(u.uRef, ref[0], ref[1], 0)
			gl.uniform1f(u.uPpm, ppm)
			if (u.uLight) {
				// shift light matrix by the block offset is done through uBlock (pr is relative to ref)
				gl.uniformMatrix4fv(u.uLight, false, lightMat)
			}
		}
		const bindShadow = (prog) => {
			if (!prog.u.uShadow) return
			gl.activeTexture(gl.TEXTURE0)
			gl.bindTexture(gl.TEXTURE_2D, shadowOn && !shadow ? this.shadowTex : this.noShadow)
			gl.uniform1i(prog.u.uShadow, 0)
			gl.uniform1f(prog.u.uShadowOn, shadowOn ? 1 : 0)
			gl.uniform2f(prog.u.uShadowTexel, 1 / this.SHADOW, 1 / this.SHADOW)
		}
		const origin = (b) => ({ ox: this.bounds.X0 + b.i * this.meta.bs, oy: this.bounds.Y0 + b.j * this.meta.bs })
		const blocks = ready.map(([b, m]) => ({ ...origin(b), g: m.gpu }))
		// what part of the world this pass can see (shadow casters reach further)
		const R = this.region
		const pad = shadow ? R.sh + 20 : 20
		const vis = (b, bb) => !(b.ox + bb[2] < R.x0 - pad || b.ox + bb[0] > R.x1 + pad || b.oy + bb[3] < R.y0 - pad || b.oy + bb[1] > R.y1 + pad)

		if (!shadow) {
			// ---- flat layers: painter's order, writing depth of the ground
			gl.enable(gl.DEPTH_TEST)
			gl.depthFunc(gl.ALWAYS)
			gl.depthMask(true)
			gl.disable(gl.CULL_FACE)
			gl.disable(gl.BLEND)
			let prog = P.ground
			gl.useProgram(prog.p)
			bindShadow(prog)
			gl.uniform3fv(prog.u.uGColor, this.gColorArr)
			gl.uniform2fv(prog.u.uGStyle, this.gStyleArr)
			for (const b of blocks) {
				const r = b.g.granges[0]
				if (!r || !r[1]) continue
				setCommon(prog, b)
				gl.bindVertexArray(b.g.ground)
				gl.drawElements(gl.TRIANGLES, r[1], gl.UNSIGNED_INT, r[0] * 4)
			}
			// ---- lines: casings then fills, by class order
			prog = P.line
			gl.useProgram(prog.p)
			bindShadow(prog)
			gl.uniform4fv(prog.u.uStyle, this.lineStyle)
			gl.uniform3fv(prog.u.uFill, this.lineFill)
			gl.uniform3fv(prog.u.uCasing, this.lineCase)
			gl.uniform1fv(prog.u.uMark, this.lineMark)
			gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE)
			for (const mode of [0, 1]) {
				gl.uniform1i(prog.u.uMode, mode)
				for (const b of blocks)
					for (const r of b.g.lranges) {
						if (r[0] !== 0 || !vis(b, r[3])) continue
						setCommon(prog, b)
						gl.bindVertexArray(b.g.lines)
						this.drawLineRange(r, b.g)
					}
			}
			gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE)
		}

		// ---- 3D: buildings, bridges, trees
		gl.depthFunc(gl.LEQUAL)
		gl.depthMask(true)
		let prog = P.mesh
		gl.useProgram(prog.p)
		bindShadow(prog)
		gl.uniform1i(prog.u.uShadowPass, shadow ? 1 : 0)
		if (!shadow) {
			gl.enable(gl.CULL_FACE)
			gl.cullFace(gl.BACK)
		}
		for (const b of blocks) {
			if (!b.g.nMesh) continue
			let bound = false
			for (const r of b.g.mranges) {
				if (!vis(b, r[2])) continue
				if (!bound) {
					setCommon(prog, b)
					gl.bindVertexArray(b.g.mesh)
					bound = true
				}
				gl.drawElements(gl.TRIANGLES, r[1], gl.UNSIGNED_INT, r[0] * 4)
			}
		}
		gl.disable(gl.CULL_FACE)
		// bridge decks
		prog = P.line
		gl.useProgram(prog.p)
		bindShadow(prog)
		gl.uniform4fv(prog.u.uStyle, this.lineStyle)
		gl.uniform3fv(prog.u.uFill, this.lineFill)
		gl.uniform3fv(prog.u.uCasing, this.lineCase)
			gl.uniform1fv(prog.u.uMark, this.lineMark)
		if (!shadow) gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE)
		for (const mode of shadow ? [] : [0, 1]) {
			gl.uniform1i(prog.u.uMode, mode)
			for (const b of blocks)
				for (const r of b.g.lranges) {
					if (r[0] !== 1 || !vis(b, r[3])) continue
					setCommon(prog, b)
					gl.bindVertexArray(b.g.lines)
					this.drawLineRange(r, b.g)
				}
		}
		gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE)
		// trees
		if (L >= -4) {
			prog = P.tree
			gl.useProgram(prog.p)
			bindShadow(prog)
			gl.uniform1i(prog.u.uShadowPass, shadow ? 1 : 0)
			gl.uniform1f(prog.u.uShadowPpm, shadowPpm)
			if (!shadow) gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE)
			for (const b of blocks) {
				if (!b.g.nTrees) continue
				let bound = false
				for (const r of b.g.tranges) {
					if (!vis(b, r[2])) continue
					if (!bound) {
						setCommon(prog, b)
						gl.bindVertexArray(b.g.trees)
						bound = true
					}
					gl.drawArrays(gl.POINTS, r[0], r[1])
				}
			}
			gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE)
		}
		// night lights into the emissive target only
		if (!shadow && L >= -1) {
			prog = P.glow
			gl.useProgram(prog.p)
			gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1])
			gl.enable(gl.BLEND)
			gl.blendFunc(gl.ONE, gl.ONE)
			gl.depthMask(false)
			// pools of light on the ground, then the lamps themselves (once they are a few pixels across)
			for (let part = 0; part < (ppm > 1.5 ? 2 : 1); part++) {
				gl.uniform1i(prog.u.uPart, part)
				for (const b of blocks) {
					if (!b.g.nGlow) continue
					setCommon(prog, b)
					gl.bindVertexArray(b.g.glows)
					gl.drawArrays(gl.POINTS, 0, b.g.nGlow)
				}
			}
			gl.depthMask(true)
			gl.disable(gl.BLEND)
			gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
		}
		gl.bindVertexArray(null)
	}
	drawLineRange(r, g) {
		const gl = this.gl
		gl.bindBuffer(gl.ARRAY_BUFFER, g.lvb)
		// instanced attributes need a base offset: rebind pointers at the range start
		const P = this.P.line.a
		const off = r[1] * LINE_STRIDE
		gl.vertexAttribPointer(P.iA, 3, gl.FLOAT, false, LINE_STRIDE, off)
		gl.vertexAttribPointer(P.iB, 3, gl.FLOAT, false, LINE_STRIDE, off + 12)
		gl.vertexAttribPointer(P.iD0, 1, gl.FLOAT, false, LINE_STRIDE, off + 24)
		gl.vertexAttribPointer(P.iCls, 1, gl.FLOAT, false, LINE_STRIDE, off + 28)
		if (P.iJ !== undefined) gl.vertexAttribPointer(P.iJ, 3, gl.FLOAT, false, LINE_STRIDE, off + 32)
		gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, r[2])
	}

	// ------------------------------------------------------------------ per frame
	// The map's extent in a camera's plane (with room for the tallest towers).
	planeExtent(cam) {
		this._ext ??= new Map()
		let e = this._ext.get(cam.key)
		if (!e) {
			const { X0, Y0, X1, Y1 } = this.bounds
			this._ext.set(cam.key, (e = planeBounds(cam, X0, Y0, X1, Y1, 250)))
		}
		return e
	}
	// Render the missing tiles for a view (any camera), nearest the centre first, within a time budget.
	// v: { cam, cu, cv, scale, W, H, dpr }. Returns the tiles wanted and how many are still missing.
	prepare(v, frameBudgetMs, maxTiles, prefetch) {
		const cam = v.cam
		const L = levelFor(v.scale * v.dpr)
		const T = tileSize(L)
		// the patch of the plane on screen (turned, while the camera turns: see View.disp)
		let hu = 0, hv = 0
		for (const [x, y] of [[1, 1], [1, -1]]) {
			const [a, b] = apply(v.dispInv || IDENTITY, (x * v.W) / 2 / v.scale, (y * v.H) / 2 / v.scale)
			hu = Math.max(hu, Math.abs(a))
			hv = Math.max(hv, Math.abs(b))
		}
		const u0 = v.cu - hu, u1 = v.cu + hu, v0 = v.cv - hv, v1 = v.cv + hv
		const ext = this.planeExtent(cam)
		const inMap = (L, i, j) => {
			const T = tileSize(L)
			return (i + 1) * T > ext.u0 && i * T < ext.u1 && (j + 1) * T > ext.v0 && j * T < ext.v1
		}
		const want = []
		const i0 = Math.floor(u0 / T), i1 = Math.floor(u1 / T), j0 = Math.floor(v0 / T), j1 = Math.floor(v1 / T)
		for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) if (inMap(L, i, j)) want.push([L, i, j])

		const t0 = performance.now()
		const missing = want.filter(([L, i, j]) => {
			const t = this.tiles.get(this.tileKey(cam, L, i, j))
			return !t || t.stale
		})
		const cu = v.cu, cv = v.cv
		missing.sort((a, b) => Math.hypot((a[1] + 0.5) * T - cu, (a[2] + 0.5) * T - cv) - Math.hypot((b[1] + 0.5) * T - cu, (b[2] + 0.5) * T - cv))
		let rendered = 0
		for (const [L, i, j] of missing) {
			if (rendered > 0 && (performance.now() - t0 > frameBudgetMs || rendered >= maxTiles)) break
			if (this.renderTile(cam, L, i, j)) rendered++
		}
		// prefetch: the next level out, and a ring around the view, when idle
		if (prefetch && rendered === 0 && performance.now() - t0 < frameBudgetMs * 0.5) {
			const pre = []
			const Lp = Math.max(-6, L - 1), Tp = tileSize(Lp)
			for (let i = Math.floor(u0 / Tp); i <= Math.floor(u1 / Tp); i++) for (let j = Math.floor(v0 / Tp); j <= Math.floor(v1 / Tp); j++) if (inMap(Lp, i, j)) pre.push([Lp, i, j])
			for (let i = i0 - 1; i <= i1 + 1; i++) for (let j = j0 - 1; j <= j1 + 1; j++) if ((i < i0 || i > i1 || j < j0 || j > j1) && inMap(L, i, j)) pre.push([L, i, j])
			for (const [L, i, j] of pre) {
				const t = this.tiles.get(this.tileKey(cam, L, i, j))
				if (t && !t.stale) {
					t.used = this.frame
					continue
				}
				if (this.renderTile(cam, L, i, j)) break
			}
		}
		// keep the tiles of a view being prepared from being evicted before it is shown
		for (const [L, i, j] of want) {
			const t = this.tiles.get(this.tileKey(cam, L, i, j))
			if (t) t.used = this.frame
		}
		return { want, L, pending: missing.length - rendered }
	}

	// Draw the cached tiles for the view, rendering missing ones within a time budget. While the camera turns,
	// tiles for the view it is turning to are rendered first, so they are ready when it gets there.
	draw(view, frameBudgetMs, maxTiles = 8) {
		const gl = this.gl
		this.frame++
		const next = view.nextView?.()
		if (next) {
			const p = this.prepare(next, Math.max(frameBudgetMs, 12), 24, false)
			view.nextPending = p.pending
		}
		const { want, L, pending } = this.prepare(view, next ? 1 : frameBudgetMs, next ? 1 : maxTiles, !next)
		this.pending = pending + (next ? view.nextPending : 0)
		const cam = view.cam
		const W = view.W, H = view.H
		const { X0, Y0, X1, Y1 } = this.bounds

		// composite
		gl.bindFramebuffer(gl.FRAMEBUFFER, null)
		gl.viewport(0, 0, view.pw, view.ph)
		const prog = this.P.comp
		gl.useProgram(prog.p)
		gl.bindVertexArray(this.compVao)
		gl.enable(gl.DEPTH_TEST)
		gl.depthFunc(gl.ALWAYS)
		gl.depthMask(true)
		gl.disable(gl.BLEND)
		gl.disable(gl.CULL_FACE)
		gl.uniform3fv(prog.u.uTint, view.tint)
		gl.uniform3fv(prog.u.uFog, view.fog)
		gl.uniform1f(prog.u.uNight, view.night)
		gl.uniform4f(prog.u.uBounds, X0, Y0, X1, Y1)
		gl.uniform4fv(prog.u.uCam, cam.u4)
		gl.uniform4f(prog.u.uView, view.cu, view.cv, (2 * view.scale) / W, (2 * view.scale) / H)
		gl.uniformMatrix2fv(prog.u.uDisp, false, view.disp || IDENTITY)
		// ground depth: d = (v/S)*C ; clip z = (d - DMID)/DHALF
		gl.uniform2f(prog.u.uDepthMap, cam.C / cam.S / DHALF, -DMID / DHALF)
		gl.uniform1i(prog.u.uColor, 0)
		gl.uniform1i(prog.u.uEmit, 1)
		gl.uniform1i(prog.u.uDepth, 2)
		const drawTile = (t) => {
			const T = tileSize(t.L)
			const a = t.i * T, b = t.j * T
			gl.uniform4f(prog.u.uWorld, a, b, a + T, b + T)
			gl.activeTexture(gl.TEXTURE0)
			gl.bindTexture(gl.TEXTURE_2D, t.color)
			gl.activeTexture(gl.TEXTURE1)
			gl.bindTexture(gl.TEXTURE_2D, t.emit)
			gl.activeTexture(gl.TEXTURE2)
			gl.bindTexture(gl.TEXTURE_2D, t.depth || this.dummyDepth())
			gl.uniform1f(prog.u.uHasDepth, t.depth ? 1 : 0)
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
			t.used = this.frame
		}
		// fallbacks: coarser cached tiles first, then finer ones, then exact
		const coarse = new Map(), fine = []
		for (const [L, i, j] of want) {
			const t = this.tiles.get(this.tileKey(cam, L, i, j))
			if (t && !t.stale) continue
			for (let k = 1; k <= 8 && L - k >= -6; k++) {
				const f = 2 ** k
				const pk = this.tileKey(cam, L - k, Math.floor(i / f), Math.floor(j / f))
				const p = this.tiles.get(pk)
				if (p) {
					coarse.set(pk, p)
					break
				}
			}
			if (L < 4)
				for (let a = 0; a < 2; a++)
					for (let b = 0; b < 2; b++) {
						const c = this.tiles.get(this.tileKey(cam, L + 1, i * 2 + a, j * 2 + b))
						if (c) fine.push(c)
					}
		}
		const exact = want.map(([L, i, j]) => this.tiles.get(this.tileKey(cam, L, i, j))).filter(Boolean)
		;[...coarse.values()].sort((a, b) => a.L - b.L).forEach(drawTile)
		fine.forEach(drawTile)
		exact.forEach(drawTile)
		gl.bindVertexArray(null)
		this.evictTiles()
		this.evictMeshes()
		this.view = { L, want: want.length }
		return this.pending
	}
	dummyDepth() {
		if (this._dd) return this._dd
		const gl = this.gl
		const t = gl.createTexture()
		gl.bindTexture(gl.TEXTURE_2D, t)
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, 1, 1)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
		return (this._dd = t)
	}
}
