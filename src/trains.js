// Live MBTA trains: feed, track snapping, extrapolated motion and rendering.
import { program, buffer } from './gl.js'
import { SUN, project, hex, ROUTE_COLORS, kindOf, SILVER_LINE } from './config.js'
import { plane, depth, IDENTITY } from './camera.js'
import { Shape, undelta, profile, profileAt, drive, braking, joinShapes, bearingToHeading, turnToward } from './motion.js'
import { transitCar, coach, cabCar, locomotive, bus, pcc, trolleyPole, POLE, section, CAR } from './models.js'
import { DEPTH_MIN, DEPTH_MAX } from './map.js'

const API = 'https://api-v3.mbta.com'
// Optional MBTA API key, baked in at build time (MBTA_API_KEY=… npm run build). It raises the rate limit from
// 20 to 1000 requests a minute; like anything in a static site it is public, so use a key made for this purpose.
const API_KEY = typeof __MBTA_API_KEY__ === 'string' ? __MBTA_API_KEY__ : ''
const VEHICLE_POLL_MS = 10000, PREDICTION_POLL_MS = 20000, HIDDEN_POLL_MS = 30000, REQUEST_TIMEOUT_MS = 12000
const DMID = (DEPTH_MIN + DEPTH_MAX) / 2, DHALF = (DEPTH_MAX - DEPTH_MIN) / 2

// Per line: acceleration (m/s²), top speed (m/s) and a typical station dwell (s).
export const PARAMS = {
	Red: { a: 1.0, vmax: 24, dwell: 25 },
	Orange: { a: 1.0, vmax: 24, dwell: 25 },
	Blue: { a: 1.0, vmax: 22, dwell: 22 },
	Green: { a: 0.9, vmax: 17, dwell: 20 },
	CR: { a: 0.55, vmax: 35, dwell: 45 },
	// Single vehicles that aren't run to predictions: they follow their route shape from report to report (see
	// placeSolo). The trolley's shapes are in transit.json with the trains'; the buses' arrive later (loadBuses).
	// (a: acceleration and braking; vmax: the most they ever do, catching up included; cruise: a brisk pace on a
	// city street, for the driving between standing still)
	Mattapan: { solo: true, a: 1.0, vmax: 17, cruise: 10 },
	Bus: { solo: true, a: 1.2, vmax: 13.5, cruise: 9 },
}
// A vehicle drawn further than this behind (or ahead of) where its positions put it is placed afresh, fading out
// where it was while it fades in where it is, over FADE seconds.
const REPLACE_BEHIND = 240, REPLACE_AHEAD = 120, FADE = 1.4
// how far a vehicle held in a queue may fall behind its positions before it is placed afresh anyway
const HELD_MAX = 600
// ?flags=elastic: a vehicle that falls behind its positions (after a silence in the feed, say) drives the stretch it
// missed instead of being placed afresh, as long as that leaves it no more than ELASTIC_MAX seconds behind.
const FLAGS = new Set(typeof location === 'undefined' ? [] : (new URLSearchParams(location.search).get('flags') || '').split(',').filter(Boolean))
const ELASTIC_MAX = 420
// Queueing: the gap kept behind the vehicle in front, standing (m) and per m/s of speed (s); and overtaking:
// a lane's width, the distance taken to pull out or back in, and how far clear of the other's nose to pull back in.
const GAP = 1.8, HEADWAY = 0.9, LANE = 3.2, PULL = 20, CLEAR = 7
// Where along a rail car its trucks are, as a fraction of its length: the body is a rigid chord between them.
const TRUCKS = { coach: 0.75, cab: 0.75, loco: 0.66, Mattapan: 0.63 }
const ON_ROUTE = 45 // metres: a bus further than this from its route shape is treated as off it
const PREDICTION_FIELDS = 'fields[prediction]=arrival_time,departure_time,stop_sequence,status,schedule_relationship,trip,stop,vehicle'
const toPrediction = (p) => {
	const a = p.attributes
	return { stop: p.relationships.stop?.data?.id, seq: a.stop_sequence, arr: a.arrival_time ? Date.parse(a.arrival_time) : null, dep: a.departure_time ? Date.parse(a.departure_time) : null, status: a.status }
}
const skipped = (p) => p.attributes.schedule_relationship === 'SKIPPED' || p.attributes.schedule_relationship === 'CANCELLED'

// ------------------------------------------------------------------ the live system
export class Trains {
	constructor(gl, base) {
		this.gl = gl
		this.base = base
		this.vehicles = new Map()
		this.skew = 0
		this.status = { ok: false, last: 0, error: null }
		this.selected = null
		this.listeners = new Set()
		this.stopNames = new Map() // names of stops outside transit.json (bus stops), learned from predictions
		this.busStops = new Map() // and where they are: id -> { x, y, n }
		this.showBuses = true
		this.fading = [] // vehicles fading out where they were, after being placed afresh: { cars, alpha, rec }
	}
	async load() {
		const t = await (await fetch(this.base + 'transit.json')).json()
		this.routes = t.routes
		this.railRoutes = { ...t.routes } // (bus routes are added to this.routes later)
		this.stops = t.stops
		this.shapes = new Map(Object.entries(t.shapes).map(([id, s]) => [id, new Shape(id, s)]))
		this.byRoute = new Map()
		for (const sh of this.shapes.values()) {
			if (!sh.route) continue
			if (!this.byRoute.has(sh.route)) this.byRoute.set(sh.route, [])
			this.byRoute.get(sh.route).push(sh)
		}
		this.groupStations()
		this.initGL()
	}
	// stations: platforms grouped by parent
	groupStations() {
		const st = new Map()
		for (const [id, s] of Object.entries(this.stops)) {
			const key = s.p || id
			if (!st.has(key)) st.set(key, { id: key, name: s.n, x: 0, y: 0, n: 0, rapid: false, cr: false })
			const e = st.get(key)
			e.x += s.x
			e.y += s.y
			e.n++
			if (s.vt === 1 || s.vt === 0) e.rapid = true
			if (s.vt === 2) e.cr = true
		}
		this.stations = [...st.values()].map((e) => ({ ...e, x: e.x / e.n, y: e.y / e.n }))
	}

	// Route shapes for the buses: fetched after the map is up, and only if buses are shown. Until they arrive
	// (or if they can't be had) buses simply move between their reported positions. The shapes are already
	// fitted to the streets, each on its own side of the road (tools/data/buses.mjs).
	async loadBuses() {
		if (this.busesLoading) return
		this.busesLoading = true
		try {
			const res = await fetch(this.base + 'buses.json')
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			const b = await res.json()
			for (const [id, s] of Object.entries(b.shapes)) {
				const sh = new Shape(id, { route: s.route, dir: s.dir, p: undelta(s.d) })
				this.shapes.set(id, sh)
				if (!this.byRoute.has(s.route)) this.byRoute.set(s.route, [])
				this.byRoute.get(s.route).push(sh)
			}
			for (const [id, r] of Object.entries(b.routes)) this.routes[id] ??= r
			this.busShapes = true
			for (const rec of this.vehicles.values()) if (rec.kind === 'Bus') this.placeSolo(rec)
		} catch (e) {
			console.warn('bus routes', e)
			this.busesLoading = false
		}
	}

	now() {
		return Date.now() + this.skew
	}
	stopName(id) {
		return this.stops[id]?.n || this.stopNames.get(id)
	}
	/** Where a vehicle is drawn: [x, y, z] in map metres. */
	position(rec) {
		if (rec.free) return rec.fx === undefined ? null : [rec.fx, rec.fy, 0]
		if (!rec.shape || rec.sDisp === undefined) return null
		const p = rec.shape.at(rec.sDisp)
		// (a lane over, while overtaking)
		const lat = this.lateral(rec, rec.sDisp)
		if (lat) (p[0] -= Math.sin(p[3]) * lat), (p[1] += Math.cos(p[3]) * lat)
		return p
	}
	/** Show or hide buses. Hidden buses aren't requested from the feed either. */
	setBuses(on) {
		if (this.showBuses === on) return
		this.showBuses = on
		if (!on) {
			for (const rec of this.vehicles.values()) if (rec.kind === 'Bus') rec.missing = 3
			if (this.vehicles.get(this.selected)?.kind === 'Bus') this.select(null)
		} else {
			this.loadBuses()
			if (!this.status.snapshot && !this.polling) this.pollVehicles()
		}
		this.emit()
	}

	// ---------------------------------------------------------------- feed
	start(snapshot) {
		if (this.showBuses) this.loadBuses()
		if (snapshot) {
			this.skew = snapshot.at - Date.now()
			this.ingestVehicles(snapshot.vehicles)
			this.ingestPredictions(snapshot.predictions)
			this.status = { ok: true, last: Date.now(), snapshot: true }
			return
		}
		this.pollVehicles()
		// a background tab polls slowly; catch up as soon as it is looked at again
		document.addEventListener('visibilitychange', () => {
			if (!document.hidden && !this.polling && Date.now() - (this.lastPoll || 0) > VEHICLE_POLL_MS) this.pollVehicles()
		})
	}
	async get(path) {
		const url = API + path + (API_KEY ? `&api_key=${encodeURIComponent(API_KEY)}` : '')
		// a request that never settles would otherwise stop the polling loop for good
		const r = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch((e) => {
			throw new Error(e.name === 'TimeoutError' ? 'timed out' : navigator.onLine === false ? 'offline' : 'network error')
		})
		if (r.status === 429) throw Object.assign(new Error('rate limited'), { retry: 30 })
		if (!r.ok) throw new Error(`HTTP ${r.status}`)
		return r.json()
	}
	// The API's Date header isn't readable cross-origin, so judge the device clock by the freshest vehicle report.
	checkClock(j) {
		let newest = 0
		for (const v of j.data || []) newest = Math.max(newest, Date.parse(v.attributes?.updated_at) || 0)
		if (!newest) return
		const sk = newest - Date.now()
		if (sk > 3000) this.skew = Math.max(this.skew, sk + 2000)
		else if (sk < -120000) this.skew = sk + 15000
	}
	async pollVehicles() {
		clearTimeout(this.vt)
		this.polling = true
		this.lastPoll = Date.now()
		let wait = VEHICLE_POLL_MS
		try {
			const fields =
				'fields[vehicle]=bearing,carriages,current_status,current_stop_sequence,direction_id,label,latitude,longitude,speed,updated_at,occupancy_status,revenue,trip,stop,route&fields[trip]=headsign,name,direction_id,shape,route_pattern'
			const j = await this.get(`/vehicles?filter[route_type]=${this.showBuses ? '0,1,2,3' : '0,1,2'}&include=trip&${fields}`)
			this.checkClock(j)
			this.ingestVehicles(j)
			this.status = { ok: true, last: Date.now() }
			const now = Date.now()
			if (!this.lastPred || now - this.lastPred > PREDICTION_POLL_MS) {
				this.lastPred = now
				this.pollPredictions()
			}
		} catch (e) {
			console.warn('vehicles', e)
			this.status = { ...this.status, ok: false, error: String(e.message || e) }
			wait = (e.retry || 15) * 1000
			if (e.retry) this.quietUntil = Date.now() + e.retry * 1000
			this.emit()
		}
		this.polling = false
		if (document.hidden) wait = Math.max(wait, HIDDEN_POLL_MS)
		this.vt = setTimeout(() => this.pollVehicles(), wait)
	}
	async pollPredictions() {
		// Trains run to their predictions: every rail line's in one request, by route. (Asking by trip took a
		// request per 60 trains, which with the vehicle polls ran close to the keyless limit of 20 a minute, and
		// over it with a second tab open.) There are far too many buses to ask for theirs, and buses don't need
		// them to move, so only the selected one's are fetched.
		if (Date.now() < (this.quietUntil || 0)) return
		this.pollSelected()
		try {
			this.ingestPredictions(await this.get(`/predictions?filter[route]=${Object.keys(this.railRoutes).map(encodeURIComponent).join(',')}&${PREDICTION_FIELDS}`))
		} catch (e) {
			console.warn('predictions', e)
			if (e.retry) this.quietUntil = Date.now() + e.retry * 1000
		}
	}
	// Next stops for the selected bus or trolley, with the stop names (bus stops aren't in transit.json).
	async pollSelected() {
		const rec = this.vehicles.get(this.selected)
		// (the trolley's predictions come with the trains')
		if (rec?.kind !== 'Bus' || !rec.tripId || this.status.snapshot || Date.now() < (this.quietUntil || 0)) return
		// selections can change quickly (stepping through a line): leave a gap between requests
		const wait = 5000 - (Date.now() - (this.lastSelectedPoll || 0))
		if (wait > 0) {
			clearTimeout(this.st)
			this.st = setTimeout(() => this.pollSelected(), wait)
			return
		}
		this.lastSelectedPoll = Date.now()
		const tripId = rec.tripId
		try {
			const j = await this.get(`/predictions?filter[trip]=${encodeURIComponent(tripId)}&include=stop&fields[stop]=name,latitude,longitude&${PREDICTION_FIELDS}`)
			for (const s of j.included || []) {
				if (s.type !== 'stop') continue
				this.stopNames.set(s.id, s.attributes.name)
				// where it is, so it can be marked on the road ahead (bus stops aren't in transit.json)
				if (s.attributes.latitude != null) {
					const [x, y] = project(s.attributes.longitude, s.attributes.latitude)
					this.busStops.set(s.id, { x, y, n: s.attributes.name })
				}
			}
			if (rec.tripId !== tripId) return
			rec.preds = (j.data || []).filter((p) => !skipped(p)).map(toPrediction).sort((a, b) => a.seq - b.seq)
			this.emit()
		} catch (e) {
			console.warn('predictions', e)
			if (e.retry) this.quietUntil = Date.now() + e.retry * 1000
		}
	}
	ingestVehicles(j) {
		const trips = new Map((j.included || []).filter((x) => x.type === 'trip').map((t) => [t.id, t]))
		const seen = new Set()
		const now = this.now()
		for (const v of j.data) {
			const a = v.attributes, rel = v.relationships
			const route = rel.route?.data?.id
			if (!route) continue
			const kind = kindOf(route)
			if (!PARAMS[kind] || (kind === 'Bus' && !this.showBuses)) continue
			if (a.latitude == null) continue
			seen.add(v.id)
			const trip = trips.get(rel.trip?.data?.id)
			let rec = this.vehicles.get(v.id)
			if (!rec) {
				rec = { id: v.id, born: performance.now(), alpha: 0, obs: [] }
				this.vehicles.set(v.id, rec)
			}
			const [x, y] = project(a.longitude, a.latitude)
			const tObs = Date.parse(a.updated_at) || now
			const tripId = rel.trip?.data?.id
			// a train starting a new trip must not keep running to the old trip's predictions
			if (rec.tripId !== tripId) rec.preds = null
			Object.assign(rec, {
				route, kind, dir: a.direction_id, label: a.label, carriages: a.carriages || [], status: a.current_status,
				stopId: rel.stop?.data?.id, seq: a.current_stop_sequence, updated: tObs, x, y, bearing: a.bearing,
				speed: a.speed, occupancy: a.occupancy_status, revenue: a.revenue, tripId,
				headsign: trip?.attributes?.headsign || rec.headsign, tripName: trip?.attributes?.name,
				shapeId: trip?.relationships?.shape?.data?.id || rec.shapeId, missing: 0,
			})
			if (PARAMS[kind].solo) this.placeSolo(rec)
			else this.place(rec)
		}
		for (const rec of this.vehicles.values()) if (!seen.has(rec.id)) rec.missing++
		this.emit()
	}
	ingestPredictions(j) {
		const byTrip = new Map()
		for (const p of j.data || []) {
			const a = p.attributes, rel = p.relationships
			const trip = rel.trip?.data?.id
			if (!trip) continue
			if (skipped(p)) continue
			if (!byTrip.has(trip)) byTrip.set(trip, [])
			byTrip.get(trip).push(toPrediction(p))
		}
		for (const rec of this.vehicles.values()) {
			const list = byTrip.get(rec.tripId)
			if (list) {
				rec.preds = list.sort((a, b) => a.seq - b.seq)
				if (!rec.solo) this.plan(rec)
			}
		}
		this.emit()
	}
	emit() {
		for (const f of this.listeners) f()
	}

	// Buses and the Mattapan trolley. There are too many to fetch predictions for, so they aren't run ahead to
	// a timetable like the trains: each report starts a glide along the route shape from where the vehicle is
	// drawn to where it now says it is, lasting about as long as the gap between reports. The drawing runs one
	// report behind, but keeps to the street, takes corners properly and never overshoots a red light.
	placeSolo(rec) {
		const b = this.mapBounds
		rec.solo = true
		rec.model = rec.kind === 'Bus' ? (SILVER_LINE[rec.route] ? 'SL' : 'Bus') : rec.kind
		rec.off = !!b && (rec.x < b.X0 || rec.x > b.X1 || rec.y < b.Y0 || rec.y > b.Y1)
		const shape = rec.kind !== 'Bus' || this.busShapes ? this.pickShape(rec) : null
		const prev = rec.free ? null : rec.shape
		// (a path joined at a terminal counts as its new trip's shape)
		const same = !!shape && !!prev && (prev === shape || prev.base === shape)
		let track = same ? prev : shape
		let r = track && track.snap(rec.x, rec.y, same ? rec.sDisp : undefined, 1500)
		if (r && r.d > ON_ROUTE && same) {
			// (on a path joined at a terminal: on its new trip, not back on the one it finished)
			if (track.base) {
				const q = track.base.snap(rec.x, rec.y)
				r = { s: q.s + track.baseAt, d: q.d }
			} else r = track.snap(rec.x, rec.y)
		}
		// starting its next trip at the end of the line: drive round onto it instead of being placed afresh
		if (shape && !same && prev && rec.sDisp !== undefined) {
			const j = this.turnRound(prev, rec.sDisp, shape, rec.x, rec.y)
			if (j) [track, r] = j
		}
		if (!r || r.d > ON_ROUTE) {
			// on a detour, pulling out of the garage, or a route we have no shape for: move freely
			if (!rec.free && rec.shape && rec.sDisp !== undefined) {
				;[rec.fx, rec.fy, , rec.fh] = rec.shape.at(rec.sDisp)
				rec.hTarget = rec.fh
			}
			rec.shape = null
			rec.segs = null
			this.placeFree(rec)
			return
		}
		if (track !== shape) {
			if (rec.shape !== track) {
				rec.sDisp -= track.offset
				// (its plan, too, measured along the joined path now)
				if (rec.segs) for (const g of rec.segs) (g.s0 -= track.offset), (g.s1 -= track.offset)
				rec.sPrev = rec.sDisp
				rec.overtake = null
				rec.shape = track
			}
		} else if (!same) {
			// joining the shape: start from where the vehicle is drawn now, if that is on the shape and behind
			let s = r.s
			const drawn = prev && rec.sDisp !== undefined ? prev.at(rec.sDisp) : rec.fx !== undefined && !prev ? [rec.fx, rec.fy] : null
			if (drawn) {
				const q = shape.snap(drawn[0], drawn[1], r.s, 600)
				if (q.d < ON_ROUTE && q.s <= r.s) s = q.s
			}
			// (from another shape, somewhere else entirely: it fades across, as any jump does)
			const was = prev && rec.sDisp !== undefined ? prev.at(rec.sDisp) : rec.fx !== undefined && rec.free ? [rec.fx, rec.fy] : null
			const to = shape.at(s)
			if (was && Math.hypot(was[0] - to[0], was[1] - to[1]) > 60) this.replace(rec, s, shape)
			rec.sDisp = s
			// (its plan was along the other shape)
			rec.segs = null
			rec.trackObs = undefined
			rec.free = false
			rec.glide = null
			rec.glideObs = undefined
			rec.shape = shape
			rec.rig = null
			rec.sPrev = s
			rec.overtake = null
		}
		rec.sObs = r.s
		if (rec.updated === rec.trackObs) return
		const T = Math.max(4, Math.min(30, (rec.updated - (rec.trackObs || rec.updated - 10000)) / 1000))
		rec.trackObs = rec.updated
		const standFirst = rec.lastStatus === 'STOPPED_AT'
		rec.lastStatus = rec.status
		const P = PARAMS[rec.kind]
		const now = this.now()
		let D = r.s - rec.sDisp
		// turned back, started the trip again from the top, or reported far away after a silence: place it afresh
		// (held in a queue: as far as update() allows it, HELD_MAX)
		const held = rec.heldAt !== undefined && performance.now() - rec.heldAt < 5000
		const tooFar = FLAGS.has('elastic') ? D / P.vmax > ELASTIC_MAX : D > Math.max(held ? HELD_MAX : REPLACE_BEHIND, P.vmax * T * 1.5)
		// (up to REPLACE_AHEAD behind is the run-on after a late report, or the position wandering: it stands)
		if (D < -REPLACE_AHEAD || tooFar) {
			this.replace(rec, r.s)
			rec.segs = null
			return
		}
		D = Math.max(0, D)
		// Drive the stretch since the last position in the time between them: briskly, standing for the rest of the
		// time if it covered little ground, and never faster than an ordinary top speed. Still moving at the end
		// (judging by its pace), it carries on that way if the next position is late, then draws up and waits.
		const u = D / T
		// (and no faster than it can get to in the distance)
		const v0 = rec.vDisp || 0
		const v1 = rec.status === 'STOPPED_AT' || u < P.cruise * 0.7 ? 0 : Math.min(P.vmax, u, Math.sqrt(v0 * v0 + 2 * P.a * D))
		const parts = drive(D, T, { a: P.a, vmax: P.vmax, cruise: P.cruise, v0, v1, standFirst })
		if (v1 > 0) {
			// (2 s on, then a firm stop: no more than about 80 m past the report, well inside REPLACE_AHEAD)
			const db = (v1 * v1) / (3 * P.a)
			const brake = braking(db, v1, 0)
			parts.push({ T: 2, D: v1 * 2, prof: profile(v1 * 2, 2, v1, P.a, P.vmax, v1) }, { T: brake.T, D: db, prof: brake })
		}
		const segs = []
		let t = now, s0 = rec.sDisp
		for (const p of parts) {
			const s1 = p.stand ? s0 : Math.min(rec.shape.len, s0 + p.D)
			segs.push(p.stand ? { t0: t, t1: t + p.T * 1000, s0, s1, dwell: true } : { t0: t, t1: t + p.T * 1000, s0, s1, prof: p.prof })
			t += p.T * 1000
			s0 = s1
		}
		rec.segs = segs
	}
	// Place a vehicle afresh at s along its shape: it fades out where it was drawn while it fades in there.
	// (onto another shape, if given)
	replace(rec, s, shape = rec.shape) {
		// (from its route, or from where it was drawn off it)
		const from = this.position(rec)
		if (from && rec.alpha > 0.05) {
			const cars = this.consist(rec)
			if (cars.length) this.fading.push({ cars, alpha: rec.alpha, rec })
		}
		// (listeners: the camera, when it is following this vehicle)
		if (from && shape) this.onReplace?.(rec, from, shape.at(s))
		rec.shape = shape
		rec.sDisp = s
		rec.vDisp = 0
		rec.rig = null
		rec.alpha = 0
		// (and forget the queue: where it was, and any overtaking)
		rec.sPrev = s
		rec.overtake = null
	}
	// With no shape to follow, glide in a straight line between reports instead.
	placeFree(rec) {
		rec.free = true
		rec.trackObs = undefined
		const reported = rec.bearing == null ? undefined : bearingToHeading(rec.bearing)
		const jump = rec.fx === undefined ? Infinity : Math.hypot(rec.x - rec.fx, rec.y - rec.fy)
		if (jump > 800) {
			rec.fx = rec.x
			rec.fy = rec.y
			rec.fh = rec.hTarget = reported ?? rec.fh ?? 0
			rec.glide = null
			rec.vDisp = 0
		} else if (rec.updated !== rec.glideObs) {
			const T = Math.max(4, Math.min(20, (rec.updated - (rec.glideObs || rec.updated - 10000)) / 1000))
			rec.glide = { x0: rec.fx, y0: rec.fy, x1: rec.x, y1: rec.y, t: 0, T }
			// face the way it is moving; a bus that has barely moved keeps the bearing it reports
			rec.hTarget = jump > 4 ? Math.atan2(rec.y - rec.fy, rec.x - rec.fx) : (reported ?? rec.hTarget)
		}
		rec.glideObs = rec.updated
	}
	updateFree(rec, dt) {
		const g = rec.glide
		if (g) {
			g.t = Math.min(g.T, g.t + dt)
			const k = g.t / g.T
			rec.fx = g.x0 + (g.x1 - g.x0) * k
			rec.fy = g.y0 + (g.y1 - g.y0) * k
			rec.vDisp = g.t < g.T ? Math.hypot(g.x1 - g.x0, g.y1 - g.y0) / g.T : 0
			if (g.t >= g.T) rec.glide = null
		}
		rec.fh = turnToward(rec.fh, rec.hTarget, 1 - Math.exp(-dt * 4))
	}

	// The way from the end of one trip onto the next (see joinShapes): [joined path, snap of the vehicle's position
	// onto it], or null if the new trip doesn't start near the old one's end or the vehicle isn't near it.
	turnRound(prev, s, next, x, y) {
		if (prev.len - s > 400) return null
		const j = joinShapes(prev, Math.max(0, s - 30), next)
		if (!j) return null
		// (near where it is on its finishing trip first: the next trip may pass close by, the other way)
		let r = j.snap(x, y, s - j.offset, 600)
		if (r.d > ON_ROUTE) r = j.snap(x, y)
		return r.d < ON_ROUTE ? [j, r] : null
	}
	// The shape a vehicle's trip follows, or failing that the nearest shape of its route and direction.
	pickShape(rec) {
		let shape = this.shapes.get(rec.shapeId)
		if (!shape || (rec.dir != null && shape.dir != null && shape.dir !== rec.dir && shape.route === rec.route)) {
			// nearest shape of the same route and direction
			let best = null
			for (const sh of this.byRoute.get(rec.route) || []) {
				if (sh.dir != null && sh.dir !== rec.dir) continue
				const r = sh.snap(rec.x, rec.y)
				if (!best || r.d < best.d) best = { sh, d: r.d }
			}
			shape = best?.sh
		}
		return shape
	}
	// Choose the shape and work out where along it the train is.
	place(rec) {
		const shape = this.pickShape(rec)
		if (!shape) {
			rec.shape = null
			return
		}
		const prev = rec.shape
		let track = prev && (prev === shape || prev.base === shape) ? prev : shape
		const changed = prev !== track
		const hint = !changed && rec.sDisp !== undefined ? rec.sDisp : undefined
		let r = track.snap(rec.x, rec.y, hint, 2500)
		if (r.d > 200) r = track.snap(rec.x, rec.y)
		rec.shape = track
		rec.off = r.d > 300
		// keep a short history for speed estimates
		rec.obs.push([rec.updated, r.s])
		while (rec.obs.length > 4) rec.obs.shift()
		if (changed) rec.obs = [[rec.updated, r.s]]
		rec.sObs = r.s
		if (changed || rec.sDisp === undefined) {
			rec.sDisp = r.s
			rec.sTarget = r.s
		}
		this.plan(rec)
	}

	stopS(shape, stopId, hint) {
		// (a path joined at a terminal passes the terminal twice: its stops are its new trip's, from where that starts)
		if (shape.base) {
			const s = this.stopS(shape.base, stopId, hint === undefined ? undefined : hint - shape.baseAt)
			return s === undefined ? undefined : s + shape.baseAt
		}
		const key = stopId
		let s = shape.stopS.get(key)
		if (s === undefined) {
			const st = this.stops[stopId] || this.busStops.get(stopId)
			if (!st) return undefined
			const r = shape.snap(st.x, st.y)
			s = r.d < 250 ? r.s : null
			shape.stopS.set(key, s)
		}
		if (s === null) return undefined
		if (hint !== undefined && s < hint - 400) {
			const st = this.stops[stopId] || this.busStops.get(stopId)
			const r = shape.snap(st.x, st.y, hint + 1500, 1600)
			if (r.d < 250) return r.s
		}
		return s
	}

	// Build a timeline of where the train will be: dwell at the current stop, then runs between predicted stops.
	plan(rec) {
		const sh = rec.shape
		if (!sh) return
		const P = PARAMS[rec.kind]
		const t0 = rec.updated
		let s0 = rec.sObs
		const segs = []
		let t = t0
		// speed estimate from recent observations
		let v0 = 0
		if (rec.obs.length >= 2) {
			const a = rec.obs[0], b = rec.obs[rec.obs.length - 1]
			if (b[0] - a[0] > 4000) v0 = Math.max(0, Math.min(P.vmax, (b[1] - a[1]) / ((b[0] - a[0]) / 1000)))
		}
		if (rec.speed != null) v0 = rec.speed
		const preds = (rec.preds || []).filter((p) => p.stop && (p.arr || p.dep))
		let started = false
		if (rec.status === 'STOPPED_AT') {
			const here = preds.find((p) => p.stop === rec.stopId && p.seq === rec.seq)
			const ss = this.stopS(sh, rec.stopId, s0)
			if (ss !== undefined && Math.abs(ss - s0) < 120) s0 = ss
			const dep = here?.dep || t0 + P.dwell * 1000
			segs.push({ t0: t, t1: Math.max(t, dep), s0, s1: s0, dwell: true, stop: rec.stopId })
			t = Math.max(t, dep)
			v0 = 0
			started = true
		}
		let sPrev = s0
		for (const p of preds) {
			if (rec.status === 'STOPPED_AT' && p.seq <= rec.seq) continue
			if (rec.status !== 'STOPPED_AT' && p.seq < rec.seq) continue
			const ss = this.stopS(sh, p.stop, sPrev)
			if (ss === undefined || ss < sPrev - 30) continue
			let arr = p.arr || (p.dep ? p.dep - P.dwell * 1000 : null)
			let dep = p.dep || (p.arr ? p.arr + P.dwell * 1000 : null)
			if (!arr) continue
			const D = Math.max(0, ss - sPrev)
			// physically shortest time for this run
			const tmin = (D / P.vmax + P.vmax / P.a) * 1000 * (v0 > 0 ? 0.7 : 1)
			if (arr - t < Math.min(tmin, 15000)) arr = t + Math.min(tmin, Math.max(arr - t, D / (P.vmax * 1.3) * 1000))
			const prof = profile(D, (arr - t) / 1000, v0, P.a, P.vmax)
			segs.push({ t0: t, t1: arr, s0: sPrev, s1: ss, prof })
			if (dep < arr) dep = arr + 5000
			segs.push({ t0: arr, t1: dep, s0: ss, s1: ss, dwell: true, stop: p.stop })
			t = dep
			v0 = 0
			sPrev = ss
			started = true
			if (segs.length > 14) break
		}
		if (!started) {
			// no predictions: roll on at the observed speed to the next stop and wait there
			const v = Math.max(v0, rec.status === 'STOPPED_AT' ? 0 : P.vmax * 0.45)
			const next = rec.stopId ? this.stopS(sh, rec.stopId, s0) : undefined
			const end = next !== undefined && next > s0 + 5 ? next : Math.min(sh.len, s0 + v * 50)
			const D = end - s0
			const T = v > 0.5 ? Math.max(4, D / v + v / P.a / 2) : 0
			if (T > 0) segs.push({ t0: t, t1: t + T * 1000, s0, s1: end, prof: profile(D, T, v, P.a, P.vmax) })
		}
		rec.segs = segs
	}
	// Position along the shape at time t (ms) and the speed there.
	evalPlan(rec, t) {
		const segs = rec.segs
		if (!segs || !segs.length) return [rec.sObs ?? 0, 0]
		if (t <= segs[0].t0) return [segs[0].s0, 0]
		for (const g of segs) {
			if (t > g.t1) continue
			if (g.dwell) return [g.s0, 0]
			const [d, v] = profileAt(g.prof, (t - g.t0) / 1000)
			return [g.s0 + d, v]
		}
		const last = segs[segs.length - 1]
		return [last.s1, 0]
	}

	// Advance every train's displayed position.
	update(dt) {
		const t = this.now()
		const pnow = performance.now()
		for (const [id, rec] of this.vehicles) {
			if (rec.missing >= 3) {
				rec.alpha -= dt * 1.5
				if (rec.alpha <= 0) {
					this.vehicles.delete(id)
					if (this.selected === id) this.select(null)
				}
				continue
			}
			rec.alpha = Math.min(1, rec.alpha + dt / FADE)
			if (rec.free) {
				this.updateFree(rec, dt)
				continue
			}
			if (!rec.shape) continue
			const [target, v] = this.evalPlan(rec, t)
			const prev = rec.sDisp
			if (prev === undefined) {
				rec.sDisp = target
				rec.vDisp = v
				continue
			}
			const behind = FLAGS.has('elastic') ? PARAMS[rec.kind].vmax * ELASTIC_MAX : REPLACE_BEHIND
			// (one held in a queue stays behind the vehicle in front, up to HELD_MAX behind its positions, and for a few
			// seconds after it is let go, while it pulls away after the one in front)
			const held = rec.heldAt !== undefined && pnow - rec.heldAt < 5000
			if (rec.solo ? (target - prev > behind && (!held || target - prev > Math.max(HELD_MAX, behind))) || prev - target > REPLACE_AHEAD : Math.abs(target - prev) > 500) {
				this.replace(rec, target)
				rec.vDisp = v
				continue
			}
			// close the gap to the plan smoothly, never rolling backwards, never faster than its top speed, and (for
			// a vehicle held up in a queue) pulling away no harder than it can
			const P = PARAMS[rec.kind]
			const k = 1 - Math.exp(-dt / 1.6)
			let next = prev + v * dt + (target - (prev + v * dt)) * k
			next = Math.max(prev, next)
			// (buses and the trolley: never faster than their top speed; trains catch up with their timetables)
			if (rec.solo) next = Math.min(next, prev + Math.max(v, P.vmax) * dt)
			if (rec.solo && P.a) next = Math.min(next, prev + ((rec.vDisp || 0) + P.a * dt) * dt)
			rec.vDisp = (next - prev) / Math.max(dt, 1e-3)
			rec.sDisp = Math.min(rec.shape.len, next)
			rec.sPrev = prev
			rec.sTarget = target
		}
		this.queue(dt)
		for (const rec of this.vehicles.values()) if (rec.solo && rec.shape && !rec.free && rec.sDisp !== undefined) this.steer(rec)
		for (const f of this.fading) f.alpha -= dt / FADE
		this.fading = this.fading.filter((f) => f.alpha > 0)
	}

	// Queueing and overtaking, among buses (and the trolley) on the streets. A vehicle with another in front of it in
	// the same lane, going the same way (whatever its route), keeps a gap of GAP metres standing, more with speed;
	// it is held only by not moving forward, never by backing up. One whose positions have it beyond a vehicle
	// standing ahead goes round it, on a straight with the lane beside it clear: out a lane to the left over PULL
	// metres, past, and back in once its tail is CLEAR metres past the other's nose.
	queue(dt) {
		const G = 60
		const grid = new Map()
		const list = []
		for (const rec of this.vehicles.values()) {
			if (!rec.solo || rec.free || !rec.shape || rec.sDisp === undefined || rec.missing >= 3 || rec.off) continue
			const [x, y, z, h] = rec.shape.at(rec.sDisp)
			const lat = this.lateral(rec, rec.sDisp)
			const e = { rec, x: x - Math.sin(h) * lat, y: y + Math.cos(h) * lat, z, h, len: CAR[rec.model].len }
			list.push(e)
			const c = Math.floor(e.x / G) * 4096 + Math.floor(e.y / G)
			if (!grid.has(c)) grid.set(c, [])
			grid.get(c).push(e)
		}
		const near = (e, f) => {
			const ci = Math.floor(e.x / G), cj = Math.floor(e.y / G)
			for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++) for (const o of grid.get(i * 4096 + j) || []) if (o !== e) f(o)
		}
		// the nearest vehicle ahead in A's own lane, and how far A may go behind it
		// (from: how far back a tail still counts as ahead; A's own centre, or its tail while it is passing)
		const ahead = (e, A, from = A.sDisp) => {
			const ux = Math.cos(e.h), uy = Math.sin(e.h)
			let limit = Infinity, lead = null
			near(e, (o) => {
				if (o.rec === A.overtake?.other) return
				// (one on a bridge or in a tunnel over or under the other's road)
				if (Math.abs(o.z - e.z) > 3) return
				let dh = Math.atan2(Math.sin(o.h - e.h), Math.cos(o.h - e.h))
				if (Math.abs(dh) > 0.6 || (o.x - e.x) * ux + (o.y - e.y) * uy <= from - A.sDisp) return
				// the other's tail, on our path?
				const tx = o.x - Math.cos(o.h) * (o.len / 2), ty = o.y - Math.sin(o.h) * (o.len / 2)
				const r = A.shape.snap(tx, ty, from + 30, 60 + A.sDisp - from)
				if (r.d > 1.8 || r.s <= from) return
				const l = r.s - e.len / 2 - (GAP + (A.vDisp || 0) * HEADWAY)
				if (l < limit) (limit = l), (lead = o)
			})
			return { limit, lead }
		}
		const hold = (A, limit) => {
			if (A.sDisp <= limit) return
			A.heldAt = performance.now()
			A.sDisp = Math.max(A.sPrev ?? A.sDisp, Math.min(A.sDisp, limit))
			A.vDisp = (A.sDisp - (A.sPrev ?? A.sDisp)) / Math.max(dt, 1e-3)
		}
		for (const e of list) {
			const A = e.rec
			const ot = A.overtake
			if (ot) {
				const B = ot.other
				if (ot.back === undefined) {
					// clear of the one it is passing (or that one has gone)?
					const bS = B.shape && B.sDisp !== undefined ? A.shape.snap(...B.shape.at(B.sDisp + CAR[B.model].len / 2).slice(0, 2), A.sDisp, 80) : null
					if (!bS || bS.d > LANE + 2 || A.sDisp - e.len / 2 > bS.s + CLEAR || B.missing >= 3) {
						// another standing close in front of it, or alongside (its nose not CLEAR behind A's tail, for
						// the longest bus): pass that one too; otherwise pull back in
						const { limit, lead } = ahead(e, A, A.sDisp - e.len / 2 - CAR.SL.len - CLEAR)
						if (lead && limit - A.sDisp < PULL && (lead.rec.vDisp || 0) < 0.5) ot.other = lead.rec
						else ot.back = Math.max(A.sDisp, ot.s0 + (ot.pull || PULL))
					}
				} else {
					// pulling back in: behind whatever is in the lane ahead
					hold(A, ahead(e, A).limit)
					if (A.sDisp > ot.back + PULL) A.overtake = null
				}
				continue
			}
			const { limit, lead } = ahead(e, A)
			if (!lead) continue
			// its positions put it beyond the one standing ahead: overtake, if it can, pulling out sharply enough to be
			// clear of it by the time it gets there (the trolley keeps to its rails, and waits)
			const B = lead.rec
			const room = limit - A.sDisp + GAP
			if (CAR[A.model].front !== undefined && (B.vDisp || 0) < 0.5 && room >= 4 && A.sTarget > limit + lead.len + e.len + GAP && this.canOvertake(A, e, grid, near)) {
				A.overtake = { other: B, s0: A.sDisp, pull: Math.min(PULL, room / 0.75) }
				continue
			}
			hold(A, limit)
		}
	}
	// Room to overtake: a straight for the next 60 m, not near the end of the route, and nothing in the lane to the
	// left from just behind to 50 m ahead.
	canOvertake(A, e, grid, near) {
		const sh = A.shape
		if (A.sDisp + 80 > sh.len) return false
		const h0 = sh.at(A.sDisp)[3]
		for (let d = 10; d <= 60; d += 10) {
			const dh = sh.at(A.sDisp + d)[3] - h0
			if (Math.abs(Math.atan2(Math.sin(dh), Math.cos(dh))) > 0.12) return false
		}
		const lx = -Math.sin(h0) * LANE, ly = Math.cos(h0) * LANE
		let clear = true
		near(e, (o) => {
			if (o.rec === A) return
			const qx = o.x - (e.x + lx), qy = o.y - (e.y + ly)
			const along = qx * Math.cos(h0) + qy * Math.sin(h0), across = -qx * Math.sin(h0) + qy * Math.cos(h0)
			if (along > -15 && along < 50 && Math.abs(across) < 2.2) clear = false
		})
		return clear
	}
	// How far to the left of its lane a vehicle is at s (overtaking), in metres.
	lateral(rec, s) {
		const ot = rec.overtake
		if (!ot) return 0
		const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t))
		const out = ease((s - ot.s0) / (ot.pull || PULL))
		return LANE * (ot.back === undefined ? out : Math.min(out, 1 - ease((s - ot.back) / PULL)))
	}

	// Buses are steered, not bent along their route: the front axle follows the lane, and the rear axle is dragged
	// after it, so the nose swings wide in a turn and the tail cuts in. A 60 ft bus's trailer hangs from the joint
	// behind its middle axle and is dragged after it on its own axle, folding at most 48 degrees.
	steer(rec) {
		const spec = CAR[rec.model]
		if (spec.front === undefined) return
		const sh = rec.shape
		const artic = rec.model === 'SL'
		const sF = rec.sDisp + (artic ? spec.joint + spec.front : spec.front)
		const wb = spec.front - (artic ? spec.middle : spec.rear)
		const F = sh.at(sF)
		const lat = this.lateral(rec, sF)
		if (lat) (F[0] -= Math.sin(F[3]) * lat), (F[1] += Math.cos(F[3]) * lat)
		const drag = (p, a, L) => {
			const dx = a[0] - p[0], dy = a[1] - p[1], d = Math.hypot(dx, dy) || 1
			return [a[0] - (dx / d) * L, a[1] - (dy / d) * L]
		}
		let g = rec.rig
		if (g) {
			// moved somewhere new rather than driven there (a jump of more than a car length in a frame), or now a
			// 60 ft bus with a rig made for a 40 ft one (a new trip on another route): start again
			if ((g.F && Math.hypot(F[0] - g.F[0], F[1] - g.F[1]) > 15) || (artic && !g.R)) g = null
			else g.M = drag(g.M, F, wb)
		}
		if (!g) {
			const M = sh.at(sF - wb)
			g = rec.rig = { M: [M[0], M[1]] }
			if (artic) {
				const R = sh.at(sF - wb - spec.middle + spec.rear)
				g.R = [R[0], R[1]]
			}
		}
		g.F = [F[0], F[1]]
		g.h1 = Math.atan2(F[1] - g.M[1], F[0] - g.M[0])
		const ux = Math.cos(g.h1), uy = Math.sin(g.h1)
		if (!artic) {
			g.c = [g.M[0] - ux * spec.rear, g.M[1] - uy * spec.rear]
			return
		}
		g.J = [g.M[0] - ux * spec.middle, g.M[1] - uy * spec.middle]
		g.R = drag(g.R, g.J, -spec.rear)
		let h2 = Math.atan2(g.J[1] - g.R[1], g.J[0] - g.R[0])
		let fold = Math.atan2(Math.sin(h2 - g.h1), Math.cos(h2 - g.h1))
		const MAX = (48 * Math.PI) / 180
		if (Math.abs(fold) > MAX) {
			h2 = g.h1 + Math.sign(fold) * MAX
			g.R = [g.J[0] - Math.cos(h2) * -spec.rear, g.J[1] - Math.sin(h2) * -spec.rear]
		}
		g.h2 = h2
	}

	// Cars of one train: [{model, x, y, z, heading, pitch, lead, tail}]
	consist(rec) {
		if (rec.free) {
			if (rec.fx === undefined) return []
			const car = { x: rec.fx, y: rec.fy, z: 0, h: rec.fh, ht: rec.fh, pitch: 0, tail: false }
			if (rec.model === 'Mattapan')
				return [
					{ ...car, model: 'Mattapan', lead: true, len: CAR.Mattapan.len },
					{ ...car, model: 'pole', lead: false, len: POLE.reach, noShadow: true, width: this.meshes.Mattapan.model.width },
				]
			if (rec.model !== 'SL') return [{ ...car, model: rec.model, lead: true, len: CAR[rec.model].len }]
			const j = CAR.SL.joint, jx = rec.fx + Math.cos(rec.fh) * j, jy = rec.fy + Math.sin(rec.fh) * j
			return [
				{ ...car, x: jx, y: jy, model: 'SLf', lead: true, len: this.meshes.SLf.model.length, sec: 1 },
				{ ...car, x: jx, y: jy, model: 'SLr', lead: false, len: this.meshes.SLr.model.length, sec: -1 },
			]
		}
		const sh = rec.shape
		if (rec.solo) {
			if (!sh || rec.sDisp === undefined) return []
			const spec = CAR[rec.model]
			const [x, y, z, h, pitch] = sh.pose(rec.sDisp, spec.len)
			const g = rec.rig
			if (rec.model === 'SL' && g?.J) {
				const fl = this.meshes.SLf.model.length, rl = this.meshes.SLr.model.length
				return [
					{ model: 'SLf', x: g.J[0], y: g.J[1], z, h: g.h1, ht: g.h1, pitch, lead: true, tail: false, len: fl, sec: 1, tracked: true },
					{ model: 'SLr', x: g.J[0], y: g.J[1], z, h: g.h2, ht: g.h2, pitch, lead: false, tail: false, len: rl, sec: -1, tracked: true },
				]
			}
			if (rec.model === 'SL') {
				// (not steered yet: both halves straight along the route, hung from the joint)
				const [jx, jy] = sh.at(rec.sDisp + spec.joint)
				const fl = this.meshes.SLf.model.length, rl = this.meshes.SLr.model.length
				return [
					{ model: 'SLf', x: jx, y: jy, z, h, ht: h, pitch, lead: true, tail: false, len: fl, sec: 1, tracked: true },
					{ model: 'SLr', x: jx, y: jy, z, h, ht: h, pitch, lead: false, tail: false, len: rl, sec: -1, tracked: true },
				]
			}
			if (rec.model === 'Bus' && g?.c) return [{ model: 'Bus', x: g.c[0], y: g.c[1], z, h: g.h1, ht: g.h1, pitch, lead: true, tail: false, len: spec.len, tracked: true }]
			// (the trolley: a rigid chord between its trucks)
			const [tx, ty, , th] = TRUCKS[rec.model] ? sh.pose(rec.sDisp, spec.len * TRUCKS[rec.model]) : [x, y, z, h]
			const cars = [{ model: rec.model, x: tx, y: ty, z, h: th, ht: th, pitch, lead: true, tail: false, len: spec.len, tracked: true }]
			if (rec.model === 'Mattapan') {
				// its pole pivots on the roof and keeps its shoe on the wire over the track behind, so it swings out
				// across the curves
				let [wx, wy] = sh.at(rec.sDisp - POLE.reach)
				const d = Math.hypot(tx - wx, ty - wy)
				if (d > 0.5) {
					const k = POLE.reach / d
					;(wx = tx - (tx - wx) * k), (wy = ty - (ty - wy) * k)
				}
				const ph = d > 0.5 ? Math.atan2(ty - wy, tx - wx) : th
				cars.push({ model: 'pole', x: tx, y: ty, z, h: ph, ht: th, pitch, lead: false, tail: false, len: POLE.reach, noShadow: true, tracked: true, width: this.meshes.Mattapan.model.width })
			}
			return cars
		}
		if (!sh) return []
		const kind = rec.kind
		const spec = CAR[kind]
		const n = kind === 'Green' ? Math.max(1, Math.min(3, rec.carriages.length || 2)) : Math.max(kind === 'CR' ? 4 : 2, Math.min(kind === 'CR' ? 10 : 8, rec.carriages.length || 6))
		const cars = []
		let s = rec.sDisp
		const outbound = rec.dir === 0
		for (let i = 0; i < n; i++) {
			let model, len
			if (kind === 'CR') {
				const locoFront = outbound
				const isLoco = locoFront ? i === 0 : i === n - 1
				const isCab = !locoFront && i === 0
				model = isLoco ? 'loco' : isCab ? 'cab' : 'coach'
				len = isLoco ? spec.loco : spec.len
			} else {
				model = kind
				len = spec.len
			}
			const c = s - len / 2
			// lead car faces forward; the last car of a rapid transit train faces back (cab ends)
			const flip = kind !== 'CR' && i === n - 1 && n > 1
			const flipLoco = kind === 'CR' && model === 'loco' && !outbound
			if (spec.artic) {
				// an articulated car: two sections, each a rigid chord between its end truck and the middle truck
				const a = len * 0.32
				const [jx, jy, z] = sh.at(c)
				const [, , , hF, pF] = sh.pose(c + a / 2, a)
				const [, , , hR, pR] = sh.pose(c - a / 2, a)
				const common = { x: jx, y: jy, z, tracked: true, len: len / 2 }
				if (!flip) {
					cars.push({ ...common, model: kind + 'F', h: hF, ht: hF, pitch: pF, sec: 1, lead: i === 0, tail: false })
					cars.push({ ...common, model: kind + 'R', h: hR, ht: hR, pitch: pR, sec: -1, lead: false, tail: i === n - 1 })
				} else {
					cars.push({ ...common, model: kind + 'R', h: hF + Math.PI, ht: hF, pitch: -pF, sec: -1, lead: false, tail: false })
					cars.push({ ...common, model: kind + 'F', h: hR + Math.PI, ht: hR, pitch: -pR, sec: 1, lead: false, tail: true })
				}
			} else {
				// a rigid chord between its two trucks
				const [x, y, z, h, pitch] = sh.pose(c, len * (TRUCKS[model] || 0.64))
				cars.push({ model, x, y, z, ht: h, tracked: true, h: flip || flipLoco ? h + Math.PI : h, pitch: flip || flipLoco ? -pitch : pitch, lead: i === 0, tail: i === n - 1, len })
			}
			s -= len + spec.gap
		}
		return cars
	}

	select(id) {
		this.selected = id
		this.emit()
		this.pollSelected()
	}

	// ---------------------------------------------------------------- rendering
	initGL() {
		const gl = this.gl
		// positions relative to the ground in the middle of the screen -> clip space, for the map's camera (see camera.js)
		const PROJECT = `uniform vec3 uProj; uniform float uDepthOff; uniform vec4 uCam; uniform mat2 uDisp;
vec4 project(vec3 pr, float dz) {
	vec2 ab = vec2(dot(pr.xy, uCam.xy), dot(pr.xy, vec2(-uCam.y, uCam.x)));
	vec2 q = uDisp * vec2(ab.x, ab.y * uCam.z + pr.z * uCam.w);
	float d = ab.y * uCam.w - pr.z * uCam.z + uDepthOff + dz;
	return vec4(q * uProj.xy, d * uProj.z, 1.0);
}`
		const VS = `#version 300 es
precision highp float;
in vec3 aPos; in vec3 aN; in vec3 aCol; in float aEmit;
in vec4 iPos;   // x, y, z relative to the view reference, heading
in vec4 iMisc;  // pitch, alpha, highlight, ghost
uniform float uScale;
${PROJECT}
out vec3 vN; out vec3 vCol; out float vEmit; out float vAlpha; out float vHi; out float vGhost; out float vZ;
void main(){
	float c = cos(iPos.w), s = sin(iPos.w), cp = cos(iMisc.x), sp = sin(iMisc.x);
	vec3 p = aPos * uScale;
	// pitch about the car's y axis, then heading about z
	p = vec3(p.x * cp - p.z * sp, p.y, p.x * sp + p.z * cp);
	vec3 w = vec3(p.x * c - p.y * s, p.x * s + p.y * c, p.z);
	vec3 n = vec3(aN.x * cp - aN.z * sp, aN.y, aN.x * sp + aN.z * cp);
	vN = vec3(n.x * c - n.y * s, n.x * s + n.y * c, n.z);
	vec3 pr = iPos.xyz + w;
	vCol = aCol; vEmit = aEmit; vAlpha = iMisc.y; vHi = iMisc.z; vGhost = iMisc.w; vZ = pr.z;
	gl_Position = project(pr, 0.0);
}`
		const FS = `#version 300 es
precision highp float;
in vec3 vN; in vec3 vCol; in float vEmit; in float vAlpha; in float vHi; in float vGhost; in float vZ;
uniform vec3 uTint; uniform float uNight; uniform vec3 uLine;
out vec4 o;
const vec3 SUN = vec3(${SUN.map((x) => x.toFixed(5)).join(',')});
void main(){
	vec3 n = normalize(vN);
	float ndl = max(dot(n, SUN), 0.0);
	vec3 amb = mix(vec3(0.60, 0.56, 0.52), vec3(0.56, 0.60, 0.71), n.z * 0.5 + 0.5);
	vec3 c = vCol * (amb + vec3(1.0, 0.95, 0.85) * 0.74 * ndl);
	c = c * uTint + vCol * vEmit * uNight * vec3(1.0, 0.86, 0.62) * 0.9;
	c = mix(c, c * 0.65 + vec3(1.0, 0.92, 0.55) * 0.35, vHi * 0.6);
	if (vGhost > 0.5) {
		// seen through the city: flat, bright and see-through, with the line colour showing
		// mostly the line's colour: the pale car bodies alone are lost against pale roofs
		c = mix(uLine, vCol, 0.4) * (0.9 + 0.3 * n.z);
		c = mix(c, vec3(1.0, 0.95, 0.7), vHi * 0.35);
		o = vec4(c, vAlpha * 0.8);
		return;
	}
	o = vec4(c, vAlpha);
}`
		this.prog = program(gl, VS, FS, 'train')
		const SVS = `#version 300 es
precision highp float;
in vec2 aC; in vec4 iPos; in vec4 iDim; // x,y,z rel, heading ; length, width, height, alpha
uniform vec2 uShadowDir;
${PROJECT}
out vec2 vL; out vec2 vDim; out float vA;
void main(){
	float c = cos(iPos.w), s = sin(iPos.w);
	vec2 half_ = vec2(iDim.x * 0.5 + 1.2, iDim.y * 0.5 + 1.2);
	vec2 l = aC * half_;
	vL = l; vDim = iDim.xy * 0.5; vA = iDim.w;
	vec2 off = uShadowDir * iDim.z * 0.55;
	vec3 pr = vec3(iPos.x + l.x * c - l.y * s + off.x, iPos.y + l.x * s + l.y * c + off.y, iPos.z + 0.06);
	gl_Position = project(pr, 0.0);
}`
		const SFS = `#version 300 es
precision highp float;
in vec2 vL; in vec2 vDim; in float vA; uniform float uStrength; out vec4 o;
void main(){
	vec2 q = abs(vL) - vDim + 0.6;
	float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.6;
	float a = (1.0 - smoothstep(-0.4, 1.4, d)) * vA * uStrength;
	o = vec4(0.12, 0.13, 0.2, a);
}`
		this.shadowProg = program(gl, SVS, SFS, 'trainShadow')
		const GVS = `#version 300 es
precision highp float;
in vec4 iG; in vec4 iC; uniform float uPx;
${PROJECT}
out vec4 vC;
void main(){
	vec3 pr = iG.xyz;
	gl_Position = project(pr, -2.0);
	gl_PointSize = iG.w * uPx;
	vC = iC;
}`
		const GFS = `#version 300 es
precision highp float;
in vec4 vC; out vec4 o;
void main(){ vec2 p = gl_PointCoord * 2.0 - 1.0; float r = dot(p, p); if (r > 1.0) discard; float g = (1.0 - r); g *= g; o = vec4(vC.rgb * (g * 0.9 + smoothstep(0.08, 0.0, r)), 1.0) * vC.a; }`
		this.glowProg = program(gl, GVS, GFS, 'trainGlow')
		// meshes
		this.meshes = {}
		const add = (key, m, line = key) => {
			const vao = gl.createVertexArray()
			gl.bindVertexArray(vao)
			buffer(gl, m.v)
			const a = this.prog.a
			const st = 40
			gl.enableVertexAttribArray(a.aPos)
			gl.vertexAttribPointer(a.aPos, 3, gl.FLOAT, false, st, 0)
			gl.enableVertexAttribArray(a.aN)
			gl.vertexAttribPointer(a.aN, 3, gl.FLOAT, false, st, 12)
			gl.enableVertexAttribArray(a.aCol)
			gl.vertexAttribPointer(a.aCol, 3, gl.FLOAT, false, st, 24)
			gl.enableVertexAttribArray(a.aEmit)
			gl.vertexAttribPointer(a.aEmit, 1, gl.FLOAT, false, st, 36)
			buffer(gl, m.i, gl.ELEMENT_ARRAY_BUFFER)
			const ib = gl.createBuffer()
			gl.bindBuffer(gl.ARRAY_BUFFER, ib)
			gl.enableVertexAttribArray(a.iPos)
			gl.vertexAttribPointer(a.iPos, 4, gl.FLOAT, false, 32, 0)
			gl.vertexAttribDivisor(a.iPos, 1)
			gl.enableVertexAttribArray(a.iMisc)
			gl.vertexAttribPointer(a.iMisc, 4, gl.FLOAT, false, 32, 16)
			gl.vertexAttribDivisor(a.iMisc, 1)
			gl.bindVertexArray(null)
			this.meshes[key] = { vao, ib, n: m.i.length, model: m, line: hex(this.colors[line] || this.colors.CR), data: new Float32Array(32 * 8), count: 0, gdata: new Float32Array(16 * 8), gcount: 0, hdata: new Float32Array(8 * 8), hcount: 0 }
		}
		this.colors = ROUTE_COLORS
		add('Red', transitCar('Red', this.colors.Red))
		add('Orange', transitCar('Orange', this.colors.Orange))
		add('Blue', transitCar('Blue', this.colors.Blue))
		const green = transitCar('Green', this.colors.Green)
		add('GreenF', section(green, 0, 1), 'Green')
		add('GreenR', section(green, 0, -1), 'Green')
		add('coach', coach(this.colors.CR))
		add('cab', cabCar(this.colors.CR))
		add('loco', locomotive(this.colors.CR))
		add('Bus', bus(this.colors.Bus))
		const sl = bus(this.colors.SL, CAR.SL.len, true)
		add('SLf', section(sl, CAR.SL.joint, 1), 'SL')
		add('SLr', section(sl, CAR.SL.joint, -1), 'SL')
		add('Mattapan', pcc(false))
		add('pole', trolleyPole(), 'Mattapan')
		// shadow quads and glows
		this.sVao = gl.createVertexArray()
		gl.bindVertexArray(this.sVao)
		buffer(gl, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]))
		const sa = this.shadowProg.a
		gl.enableVertexAttribArray(sa.aC)
		gl.vertexAttribPointer(sa.aC, 2, gl.FLOAT, false, 0, 0)
		this.sBuf = gl.createBuffer()
		gl.bindBuffer(gl.ARRAY_BUFFER, this.sBuf)
		gl.enableVertexAttribArray(sa.iPos)
		gl.vertexAttribPointer(sa.iPos, 4, gl.FLOAT, false, 32, 0)
		gl.vertexAttribDivisor(sa.iPos, 1)
		gl.enableVertexAttribArray(sa.iDim)
		gl.vertexAttribPointer(sa.iDim, 4, gl.FLOAT, false, 32, 16)
		gl.vertexAttribDivisor(sa.iDim, 1)
		this.gVao = gl.createVertexArray()
		gl.bindVertexArray(this.gVao)
		this.gBuf = gl.createBuffer()
		gl.bindBuffer(gl.ARRAY_BUFFER, this.gBuf)
		const ga = this.glowProg.a
		gl.enableVertexAttribArray(ga.iG)
		gl.vertexAttribPointer(ga.iG, 4, gl.FLOAT, false, 32, 0)
		gl.enableVertexAttribArray(ga.iC)
		gl.vertexAttribPointer(ga.iC, 4, gl.FLOAT, false, 32, 16)
		gl.bindVertexArray(null)
		this.sData = new Float32Array(8 * 64)
		this.gData = new Float32Array(8 * 64)
	}

	// Build per-frame instance lists. Returns the screen-space car list for picking/labels.
	draw(view, mapBounds) {
		const gl = this.gl
		const cam = view.cam
		const [refX, refY] = view.groundCenter()
		const W = view.W, H = view.H
		let hu = W / 2 / view.scale + 60, hv = H / 2 / view.scale + 60
		// while the camera turns, the screen covers a turned (and stretched) patch of the plane
		if (view.disp !== IDENTITY) hu = hv = Math.hypot(hu, hv) * 1.5
		// model scale: at far zooms, trains are drawn larger than life so they stay legible
		const minPx = 9 // a car is at least this many CSS px long
		const exag = Math.max(1, Math.min(9, minPx / (21 * view.scale)))
		this.exag = exag
		for (const m of Object.values(this.meshes)) m.count = m.gcount = m.hcount = 0
		let ns = 0, ng = 0
		const screen = []
		const ghosts = []
		const night = view.night
		const push = (arr, n, stride, vals) => {
			if ((n + 1) * stride > arr.length) {
				const b = new Float32Array(arr.length * 2)
				b.set(arr)
				arr = b
			}
			arr.set(vals, n * stride)
			return arr
		}
		// live vehicles, then the copies fading out where vehicles were before being placed afresh
		const items = []
		for (const rec of this.vehicles.values()) {
			if ((!rec.shape && !rec.free) || rec.alpha <= 0 || rec.off) continue
			const cars = this.consist(rec)
			if (cars.length) items.push({ rec, cars, alpha: rec.alpha, live: true })
		}
		for (const f of this.fading) if (!f.rec.off) items.push({ rec: f.rec, cars: f.cars, alpha: f.alpha, live: false })
		for (const { rec, cars, alpha, live } of items) {
			// (a fading copy left behind is not the selected one)
			const sel = live && this.selected === rec.id ? 1 : 0
			let any = false
			let gap = 0
			for (const c of cars) {
				c.len2 = c.len
				const [u, v] = plane(cam, c.x, c.y, c.z)
				if (Math.abs(u - view.cu) > hu + 200 * exag || Math.abs(v - view.cv) > hv + 200 * exag) continue
				if (c.x < mapBounds.X0 - 300 || c.x > mapBounds.X1 + 300 || c.y < mapBounds.Y0 - 300 || c.y > mapBounds.Y1 + 300) continue
				any = true
				const ghost = c.z < -1.5 ? 1 : 0
				const key = c.model
				const m = this.meshes[key]
				// exaggerated cars spread out along the track from the lead car, and move further to their own
				// side of it, so enlarged trains on neighbouring tracks still pass rather than overlap
				let x = c.x, y = c.y
				if (exag > 1) {
					const lead = cars[0]
					const side = c.tracked ? ((c.width ?? m.model.width) / 2 + 0.3) * (exag - 1) : 0
					x = lead.x + (c.x - lead.x) * exag + Math.sin(c.ht) * side
					y = lead.y + (c.y - lead.y) * exag - Math.cos(c.ht) * side
				}
				c.dx = x
				c.dy = y
				const z = c.z
				if (z > -7) {
					m.data = push(m.data, m.count, 8, [x - refX, y - refY, z, c.h, c.pitch, alpha, sel, 0])
					m.count++
				}
				// the selected vehicle shows faintly through whatever hides it (drawn only where something is in front)
				if (sel && live && !ghost) {
					m.hdata = push(m.hdata, m.hcount, 8, [x - refX, y - refY, z, c.h, c.pitch, alpha * 0.45, sel, 1])
					m.hcount++
				}
				if (ghost) {
					m.gdata = push(m.gdata, m.gcount, 8, [x - refX, y - refY, z, c.h, c.pitch, alpha * Math.min(1, (-c.z - 1.5) / 3), sel, 1])
					m.gcount++
				}
				if (!ghost && !c.noShadow) {
					// (a section of an articulated vehicle is placed at its joint: its shadow lies to one side of it)
					const off = c.sec ? (c.sec * c.len * exag) / 2 : 0
					const shx = x + Math.cos(c.h) * off, shy = y + Math.sin(c.h) * off
					this.sData = push(this.sData, ns, 8, [shx - refX, shy - refY, z, c.h, c.len * exag, (m.model.width + 0.1) * exag, Math.min(3.6, m.model.height) * exag, alpha])
					ns++
				}
				if (c.lead || c.tail) {
					const mdl = m.model
					if (mdl.lights && (night > 0.05 || exag < 1.5)) {
						// lights sit on the outward cab end
						const ch = Math.cos(c.h), sh2 = Math.sin(c.h)
						const lx = mdl.lights.x * exag, ly = mdl.lights.y * exag
						const isFront = c.lead
						const col = isFront ? [1, 0.93, 0.75] : [1, 0.18, 0.12]
						const a = (isFront ? 0.9 : 0.75) * Math.max(night, 0.0) * alpha * (ghost ? 0.3 : 1)
						if (a > 0.01)
							for (const side of [1, -1]) {
								const px = x + ch * lx - sh2 * ly * side, py = y + sh2 * lx + ch * ly * side
								this.gData = push(this.gData, ng, 8, [px - refX, py - refY, z + mdl.lights.z * exag, (isFront ? 2.2 : 1.4) * exag, col[0], col[1], col[2], a])
								ng++
							}
					}
				}
			}
			if (any && live) {
				// where the train was drawn (cars culled off screen keep their true position: near enough)
				const lead = cars[0], last = cars[cars.length - 1]
				const [sx, sy] = view.worldToScreen(lead.dx ?? lead.x, lead.dy ?? lead.y, Math.max(lead.z, 0))
				const [ex, ey] = view.worldToScreen(last.dx ?? last.x, last.dy ?? last.y, Math.max(last.z, 0))
				screen.push({ rec, sx, sy, ex, ey, ghost: lead.z < -1.5, solo: !!rec.solo })
			}
		}
		const proj = [(2 * view.scale) / W, (2 * view.scale) / H, 1 / DHALF]
		const depthOff = depth(cam, refX, refY, 0) - DMID
		const setView = (p) => {
			gl.uniform3fv(p.u.uProj, proj)
			gl.uniform1f(p.u.uDepthOff, depthOff)
			gl.uniform4fv(p.u.uCam, cam.u4)
			gl.uniformMatrix2fv(p.u.uDisp, false, view.disp)
		}
		// blob shadows
		gl.enable(gl.DEPTH_TEST)
		gl.depthFunc(gl.LEQUAL)
		gl.depthMask(false)
		gl.enable(gl.BLEND)
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
		if (ns) {
			const p = this.shadowProg
			gl.useProgram(p.p)
			setView(p)
			const hor = Math.hypot(SUN[0], SUN[1])
			const k = hor / SUN[2]
			gl.uniform2f(p.u.uShadowDir, (-SUN[0] / hor) * k, (-SUN[1] / hor) * k)
			gl.uniform1f(p.u.uStrength, 0.42 * (1 - night * 0.7))
			gl.bindVertexArray(this.sVao)
			gl.bindBuffer(gl.ARRAY_BUFFER, this.sBuf)
			gl.bufferData(gl.ARRAY_BUFFER, this.sData.subarray(0, ns * 8), gl.STREAM_DRAW)
			gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, ns)
		}
		// cars
		gl.depthMask(true)
		gl.disable(gl.BLEND)
		gl.enable(gl.CULL_FACE)
		const p = this.prog
		gl.useProgram(p.p)
		setView(p)
		gl.uniform1f(p.u.uScale, exag)
		gl.uniform3fv(p.u.uTint, view.tint)
		gl.uniform1f(p.u.uNight, night)
		const drawSet = (field, countField) => {
			for (const m of Object.values(this.meshes)) {
				const n = m[countField]
				if (!n) continue
				gl.uniform3fv(p.u.uLine, m.line)
				gl.bindVertexArray(m.vao)
				gl.bindBuffer(gl.ARRAY_BUFFER, m.ib)
				gl.bufferData(gl.ARRAY_BUFFER, m[field].subarray(0, n * 8), gl.STREAM_DRAW)
				gl.drawElementsInstanced(gl.TRIANGLES, m.n, gl.UNSIGNED_SHORT, 0, n)
			}
		}
		gl.enable(gl.BLEND)
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
		// the selected vehicle where buildings or trees hide it: only where the map's depth is nearer. Drawn before
		// the solid cars, so where nothing hides it the solid car covers it (its own inner parts don't show through).
		gl.depthFunc(gl.GREATER)
		gl.depthMask(false)
		drawSet('hdata', 'hcount')
		gl.depthFunc(gl.LEQUAL)
		gl.depthMask(true)
		// solid cars, depth-tested against the map (so buildings and the ground hide them)
		drawSet('data', 'count')
		// x-ray for trains in tunnels
		gl.disable(gl.CULL_FACE)
		gl.disable(gl.DEPTH_TEST)
		gl.depthMask(false)
		gl.enable(gl.BLEND)
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
		drawSet('gdata', 'gcount')
		gl.enable(gl.DEPTH_TEST)
		gl.depthMask(true)
		gl.disable(gl.BLEND)
		// headlights
		if (ng) {
			const g = this.glowProg
			gl.useProgram(g.p)
			setView(g)
			gl.uniform1f(g.u.uPx, view.scale * view.dpr * 2.2)
			gl.enable(gl.BLEND)
			gl.blendFunc(gl.ONE, gl.ONE)
			gl.depthMask(false)
			gl.bindVertexArray(this.gVao)
			gl.bindBuffer(gl.ARRAY_BUFFER, this.gBuf)
			gl.bufferData(gl.ARRAY_BUFFER, this.gData.subarray(0, ng * 8), gl.STREAM_DRAW)
			gl.drawArrays(gl.POINTS, 0, ng)
			gl.depthMask(true)
		}
		gl.disable(gl.BLEND)
		gl.bindVertexArray(null)
		this.onScreen = screen
		return screen
	}
}
