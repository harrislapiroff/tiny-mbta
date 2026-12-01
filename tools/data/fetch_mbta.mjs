// Downloads what transit.py needs from the MBTA API → mbta.json: rail routes, their patterns, shapes and stops.
//
//   node tools/data/fetch_mbta.mjs [out-dir]
import { writeFileSync } from 'node:fs'
import { api } from './mbta.mjs'

const out = process.argv[2] || '.'
const routes = await api('/routes?filter[type]=0,1,2')
const ids = routes.data.map((r) => r.id)
const patterns = { data: [], included: [] }, shapes = { data: [] }
for (let i = 0; i < ids.length; i += 12) {
	const batch = ids.slice(i, i + 12).join(',')
	const p = await api(`/route_patterns?filter[route]=${batch}&include=representative_trip`)
	patterns.data.push(...p.data)
	patterns.included.push(...(p.included || []))
	shapes.data.push(...(await api(`/shapes?filter[route]=${batch}`)).data)
}
// (platforms only: each names its parent station, which is all transit.py needs of it)
const stops = await api('/stops?filter[route_type]=0,1,2')
writeFileSync(`${out}/mbta.json`, JSON.stringify({ routes, patterns, shapes, stops }))
console.log(`${ids.length} routes, ${patterns.data.length} patterns, ${shapes.data.length} shapes, ${stops.data.length} stops → ${out}/mbta.json`)
