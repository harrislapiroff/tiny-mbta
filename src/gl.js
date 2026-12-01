export function createGL(canvas) {
	const gl = canvas.getContext('webgl2', { antialias: true, depth: true, stencil: false, alpha: false, premultipliedAlpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: false })
	return gl
}

const cache = new Map()
export function program(gl, vs, fs, name = '') {
	const key = vs + '\u0000' + fs
	if (cache.has(key)) return cache.get(key)
	const mk = (type, src) => {
		const s = gl.createShader(type)
		gl.shaderSource(s, src)
		gl.compileShader(s)
		if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
			const log = gl.getShaderInfoLog(s)
			const lines = src.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n')
			throw new Error(`${name} shader: ${log}\n${lines}`)
		}
		return s
	}
	const p = gl.createProgram()
	gl.attachShader(p, mk(gl.VERTEX_SHADER, vs))
	gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs))
	gl.linkProgram(p)
	if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`${name} link: ${gl.getProgramInfoLog(p)}`)
	const u = {}
	const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS)
	for (let i = 0; i < n; i++) {
		const info = gl.getActiveUniform(p, i)
		const nm = info.name.replace(/\[0\]$/, '')
		u[nm] = gl.getUniformLocation(p, info.name)
	}
	const a = {}
	const na = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES)
	for (let i = 0; i < na; i++) {
		const info = gl.getActiveAttrib(p, i)
		a[info.name] = gl.getAttribLocation(p, info.name)
	}
	const prog = { p, u, a }
	cache.set(key, prog)
	return prog
}

export function buffer(gl, data, target = gl.ARRAY_BUFFER, usage = gl.STATIC_DRAW) {
	const b = gl.createBuffer()
	gl.bindBuffer(target, b)
	gl.bufferData(target, data, usage)
	return b
}

// column-major 4x4 helpers (Float64 for setup, uploaded as Float32)
export function mat4() {
	return new Float64Array(16)
}
export function mul(a, b) {
	const o = new Float64Array(16)
	for (let c = 0; c < 4; c++)
		for (let r = 0; r < 4; r++) {
			let s = 0
			for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]
			o[c * 4 + r] = s
		}
	return o
}
