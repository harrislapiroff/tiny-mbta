// The loading cover's little Red Line train, lapping an oval of track while the city loads.
import { transitCar } from './models.js'

export function welcomeTrain(canvas) {
	const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true })
	if (!gl) return () => {}
	const VS = `#version 300 es
in vec3 aPos; in vec3 aN; in vec3 aCol;
uniform vec4 uCar; // x, y, heading, z
uniform vec3 uProj; uniform float uEl;
out vec3 vN; out vec3 vCol;
void main(){
	float c = cos(uCar.z), s = sin(uCar.z);
	vec3 p = vec3(aPos.x * c - aPos.y * s + uCar.x, aPos.x * s + aPos.y * c + uCar.y, aPos.z + uCar.w);
	vN = vec3(aN.x * c - aN.y * s, aN.x * s + aN.y * c, aN.z);
	vCol = aCol;
	float se = sin(uEl), ce = cos(uEl);
	gl_Position = vec4(p.x * uProj.x, (p.y * se + p.z * ce) * uProj.y, (p.y * ce - p.z * se) * uProj.z, 1.0);
}`
	const FS = `#version 300 es
precision highp float; in vec3 vN; in vec3 vCol; uniform float uAlpha; uniform vec3 uSun; out vec4 o;
void main(){ vec3 n = normalize(vN); float d = max(dot(n, uSun), 0.0);
	vec3 amb = mix(vec3(0.6, 0.56, 0.52), vec3(0.56, 0.6, 0.71), n.z * 0.5 + 0.5);
	o = vec4(vCol * (amb + 0.74 * d * vec3(1.0, 0.95, 0.85)), 1.0) * uAlpha; }`
	const mk = (t, s) => {
		const x = gl.createShader(t)
		gl.shaderSource(x, s)
		gl.compileShader(x)
		return x
	}
	const p = gl.createProgram()
	gl.attachShader(p, mk(gl.VERTEX_SHADER, VS))
	gl.attachShader(p, mk(gl.FRAGMENT_SHADER, FS))
	gl.linkProgram(p)
	const U = (n) => gl.getUniformLocation(p, n)
	const loc = (n) => gl.getAttribLocation(p, n)
	const vao = (v, i) => {
		const a = gl.createVertexArray()
		gl.bindVertexArray(a)
		const b = gl.createBuffer()
		gl.bindBuffer(gl.ARRAY_BUFFER, b)
		gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW)
		gl.enableVertexAttribArray(loc('aPos'))
		gl.vertexAttribPointer(loc('aPos'), 3, gl.FLOAT, false, 40, 0)
		gl.enableVertexAttribArray(loc('aN'))
		gl.vertexAttribPointer(loc('aN'), 3, gl.FLOAT, false, 40, 12)
		gl.enableVertexAttribArray(loc('aCol'))
		gl.vertexAttribPointer(loc('aCol'), 3, gl.FLOAT, false, 40, 24)
		const e = gl.createBuffer()
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, e)
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, i, gl.STATIC_DRAW)
		gl.bindVertexArray(null)
		return { a, n: i.length }
	}
	const car = transitCar('Red', '#DA291C')
	const carV = vao(car.v, car.i)
	// an oval of track, sampled by arc length
	const RX = 38, RY = 21
	const N = 720
	const P = []
	let L = 0
	for (let k = 0; k <= N; k++) {
		const t = (k / N) * Math.PI * 2
		const x = RX * Math.cos(t), y = RY * Math.sin(t)
		if (k) L += Math.hypot(x - P[k - 1][0], y - P[k - 1][1])
		P.push([x, y, L])
	}
	const at = (s) => {
		s = ((s % L) + L) % L
		let a = 0, b = N
		while (b - a > 1) {
			const m = (a + b) >> 1
			if (P[m][2] <= s) a = m
			else b = m
		}
		const f = (s - P[a][2]) / (P[b][2] - P[a][2] || 1)
		return [P[a][0] + (P[b][0] - P[a][0]) * f, P[a][1] + (P[b][1] - P[a][1]) * f]
	}
	// track: ballast, sleepers, rails
	const v = [], idx = []
	const quad = (pts, col) => {
		const b = v.length / 10
		for (const q of pts) v.push(q[0], q[1], q[2], 0, 0, 1, col[0], col[1], col[2], 0)
		idx.push(b, b + 1, b + 2, b, b + 2, b + 3)
	}
	const ribbon = (off0, off1, z, col, step = 2) => {
		for (let s = 0; s < L; s += step) {
			const a = at(s), b = at(s + step)
			const na = norm(at(s + 0.5), at(s - 0.5)), nb = norm(at(s + step + 0.5), at(s + step - 0.5))
			quad([[a[0] + na[0] * off0, a[1] + na[1] * off0, z], [b[0] + nb[0] * off0, b[1] + nb[1] * off0, z], [b[0] + nb[0] * off1, b[1] + nb[1] * off1, z], [a[0] + na[0] * off1, a[1] + na[1] * off1, z]], col)
		}
	}
	const norm = (a, b) => {
		const dx = a[0] - b[0], dy = a[1] - b[1], l = Math.hypot(dx, dy) || 1
		return [-dy / l, dx / l]
	}
	ribbon(-2.8, 2.8, 0, [0.67, 0.62, 0.57])
	for (let s = 0; s < L; s += 0.75) {
		const a = at(s), b = at(s + 0.26), n = norm(b, a)
		quad([[a[0] - n[0] * 1.35, a[1] - n[1] * 1.35, 0.06], [b[0] - n[0] * 1.35, b[1] - n[1] * 1.35, 0.06], [b[0] + n[0] * 1.35, b[1] + n[1] * 1.35, 0.06], [a[0] + n[0] * 1.35, a[1] + n[1] * 1.35, 0.06]], [0.42, 0.35, 0.3])
	}
	ribbon(0.66, 0.8, 0.14, [0.82, 0.83, 0.85], 1)
	ribbon(-0.8, -0.66, 0.14, [0.82, 0.83, 0.85], 1)
	const trackV = vao(new Float32Array(v), new Uint32Array(idx))
	const sun = [-0.66, -0.35, 0.67]

	let raf = 0, alive = true, t0 = performance.now()
	const frame = (now) => {
		if (!alive) return
		raf = requestAnimationFrame(frame)
		const dpr = Math.min(2, devicePixelRatio || 1)
		const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr)
		if (!w || !h) return
		if (canvas.width !== w || canvas.height !== h) {
			canvas.width = w
			canvas.height = h
		}
		gl.viewport(0, 0, w, h)
		gl.clearColor(0, 0, 0, 0)
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
		gl.enable(gl.DEPTH_TEST)
		gl.useProgram(p)
		const el = 0.8
		const k = 2 / (RX * 2 + 22)
		gl.uniform3f(U('uProj'), k, (k * w) / h, 0.008)
		gl.uniform1f(U('uEl'), el)
		gl.uniform3fv(U('uSun'), sun)
		gl.uniform1f(U('uAlpha'), 1)
		gl.uniform4f(U('uCar'), 0, 0, 0, 0)
		gl.bindVertexArray(trackV.a)
		gl.drawElements(gl.TRIANGLES, trackV.n, gl.UNSIGNED_INT, 0)
		gl.enable(gl.CULL_FACE)
		const t = (now - t0) / 1000
		// ease in and out of a station stop each lap
		const lap = 8
		const ph = (t % lap) / lap
		const s0 = Math.floor(t / lap) * L + L * (ph < 0.16 ? 0 : ph > 0.84 ? 1 : 0) + (ph >= 0.16 && ph <= 0.84 ? L * smooth((ph - 0.16) / 0.68) : 0)
		for (let c = 0; c < 3; c++) {
			const s = s0 - c * 21.9 - 10.5
			const a = at(s + 10), b = at(s - 10)
			const m = at(s)
			gl.uniform4f(U('uCar'), (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.atan2(a[1] - b[1], a[0] - b[0]) + (c === 2 ? Math.PI : 0), 0.15)
			gl.bindVertexArray(carV.a)
			gl.drawElements(gl.TRIANGLES, carV.n, gl.UNSIGNED_SHORT, 0)
			void m
		}
		gl.disable(gl.CULL_FACE)
	}
	const smooth = (x) => x * x * (3 - 2 * x)
	raf = requestAnimationFrame(frame)
	return () => {
		alive = false
		cancelAnimationFrame(raf)
	}
}
