import { createGL } from './gl.js'
import { MapRenderer } from './map.js'
import { View } from './view.js'
import { skyState } from './sky.js'
import { S, project, hex } from './config.js'
import { Trains } from './trains.js'
import { Overlay } from './overlay.js'
import { UI } from './ui.js'
import { welcomeTrain } from './welcome.js'

const params = new URLSearchParams(location.search)
const canvas = document.getElementById('gl')
const cover = document.getElementById('welcome')
const stopWelcome = welcomeTrain(document.getElementById('welcome-train'))

// The cover is the colour the map fades into: tinted for night like the map itself.
{
	const sky = skyState(Date.now())
	const fog = hex('#d9e0e3').map((c, i) => Math.round(c * sky.tint[i] * 255))
	cover.style.setProperty('--fog', fog.join(' '))
	if (sky.night > 0.5) {
		cover.style.setProperty('--ink', '#e8edf1')
		cover.style.setProperty('--glow', 'rgb(8 13 32 / .5)')
	}
	document.querySelector('meta[name=theme-color]').content = `rgb(${fog.join(',')})`
}

const gl = createGL(canvas)
if (!gl) {
	cover.querySelector('p').textContent = 'Tiny MBTA needs WebGL 2, which this browser doesn’t offer.'
	stopWelcome()
	throw new Error('no webgl2')
}
const view = new View(canvas)
const map = new MapRenderer(gl, './')
const trains = new Trains(gl, './')
let overlay, ui
window.__tiny = { view, map, trains }

const START = { lon: -71.0605, lat: 42.3555, scale: 0.55 }

async function boot() {
	await Promise.all([map.load(), trains.load()])
	view.setBounds(map.bounds)
	view.resize()
	const [x, y] = project(START.lon, START.lat)
	view.cu = x
	view.cv = y * S
	view.scale = Number(params.get('z')) || START.scale
	if (params.get('at')) {
		const [lon, lat] = params.get('at').split(',').map(Number)
		const [ax, ay] = project(lon, lat)
		view.cu = ax
		view.cv = ay * S
	}
	if (params.get('xy')) {
		const [ax, ay] = params.get('xy').split(',').map(Number)
		view.cu = ax
		view.cv = ay * S
	}
	view.clamp()
	trains.mapBounds = map.bounds
	if (params.has('clean')) for (const id of ['hud', 'zoom', 'panel-toggle']) document.getElementById(id).style.display = 'none'
	overlay = new Overlay(document.getElementById('labels'), trains)
	ui = new UI(trains, view)
	view.attach((x, y) => pick(x, y, true))
	view.hover = (x, y) => canvas.classList.toggle('clickable', !!pick(x, y, false))
	document.getElementById('zoom-in').onclick = () => view.animateTo(view.cu, view.cv, view.scale * 1.8, 350)
	document.getElementById('zoom-out').onclick = () => view.animateTo(view.cu, view.cv, view.scale / 1.8, 350)
	window.addEventListener('resize', () => view.resize())
	window.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && trains.selected) trains.select(null)
	})
	// a lost GPU context can't be patched up piecemeal: start over cleanly
	canvas.addEventListener('webglcontextlost', (e) => e.preventDefault())
	canvas.addEventListener('webglcontextrestored', () => location.reload())
	if (params.get('snapshot')) {
		const snap = await (await fetch('snapshot.json')).json()
		trains.start(snap)
	} else trains.start()
	requestAnimationFrame(loop)
}

function pick(x, y, act) {
	const list = trains.onScreen || []
	let best = null, bd = 18
	for (const t of list) {
		const dx = t.ex - t.sx, dy = t.ey - t.sy
		const L2 = dx * dx + dy * dy || 1
		const k = Math.max(0, Math.min(1, ((x - t.sx) * dx + (y - t.sy) * dy) / L2))
		const d = Math.hypot(x - (t.sx + dx * k), y - (t.sy + dy * k))
		if (d < bd) {
			bd = d
			best = t
		}
	}
	if (act) {
		trains.select(best ? best.rec.id : null)
		if (best) ui.setFollow(true)
	}
	return best
}

let lastT = performance.now(), opened = false
const bootAt = performance.now()
let fpsN = 0, fpsT = performance.now()
function loop(now) {
	requestAnimationFrame(loop)
	const dt = Math.min(0.1, (now - lastT) / 1000)
	lastT = now
	view.step(now, dt)
	map.pumpRegions(view.cu, view.cv / S)
	const sky = skyState(Date.now())
	view.tint = sky.tint
	view.night = sky.night
	view.fog = hex('#d9e0e3').map((c, i) => c * sky.tint[i])
	gl.bindFramebuffer(gl.FRAMEBUFFER, null)
	gl.viewport(0, 0, view.pw, view.ph)
	gl.clearColor(view.fog[0], view.fog[1], view.fog[2], 1)
	gl.depthMask(true)
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
	// spend more of the frame on tiles while the cover is up or the view is still
	const moving = view.dragging || view.zoomAnim || view.vel[0] || view.vel[1] || view.follow || now - (view.touched || 0) < 250
	const budget = !opened ? 40 : moving ? 3 : 6
	const pending = map.draw(view, budget, !opened ? 64 : moving ? (map.mobile ? 1 : 2) : 4)
	trains.update(dt)
	const screen = trains.draw(view, map.bounds)
	overlay.resize(view)
	overlay.draw(view, screen)
	if (!opened && !params.has('hold') && now - bootAt > 1200 && ((pending === 0 && (trains.status.ok || trains.status.error)) || now - bootAt > 20000)) open()
	fpsN++
	if (now - fpsT > 1000) {
		window.__tiny.fps = (fpsN * 1000) / (now - fpsT)
		fpsN = 0
		fpsT = now
	}
	govern(now, dt)
}

// If frames run long while the map is settled and visible, render at a lower resolution rather than stutter.
let slow = 0
function govern(now, dt) {
	if (!opened || document.hidden || map.pending > 0 || now - bootAt < 8000) {
		slow = 0
		return
	}
	slow = dt > 0.024 ? slow + 1 : Math.max(0, slow - 2)
	if (slow > 90 && view.dpr > 1.25) {
		view.dprCap = Math.max(1.25, view.dpr - 0.5)
		view.resize()
		slow = 0
		console.info('Tiny MBTA: lowering resolution to', view.dpr)
	}
}

function open() {
	opened = true
	// a gentle settle from a little further out, as the cover lifts
	const target = view.scale
	view.scale = Math.max(view.minScale, target * 0.62)
	view.animateTo(view.cu, view.cv, target, 2600)
	cover.classList.add('open')
	setTimeout(() => {
		cover.remove()
		stopWelcome()
	}, 2200)
}

boot().catch((e) => {
	console.error(e)
	document.body.dataset.error = String(e.stack || e)
})
