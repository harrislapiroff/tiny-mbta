// Saves the live feed to public/snapshot.json, for offline development (?snapshot=1 in dev builds).
//
//   node tools/snapshot.mjs
//
// The same requests the page makes: every vehicle, and predictions for the trains' trips.
import { writeFileSync } from 'node:fs'
import { api } from './data/mbta.mjs'
import { kindOf } from '../src/config.js'

const vehicles = await api(
	'/vehicles?filter[route_type]=0,1,2,3&include=trip&fields[vehicle]=bearing,carriages,current_status,current_stop_sequence,direction_id,label,latitude,longitude,speed,updated_at,occupancy_status,revenue,trip,stop,route&fields[trip]=headsign,name,direction_id,shape,route_pattern',
)
const at = Date.now()
const trips = vehicles.data.filter((v) => !['Bus', 'Mattapan'].includes(kindOf(v.relationships.route?.data?.id))).map((v) => v.relationships.trip?.data?.id).filter(Boolean)
const predictions = { data: [] }
for (let i = 0; i < trips.length; i += 60) {
	const j = await api(`/predictions?filter[trip]=${trips.slice(i, i + 60).map(encodeURIComponent).join(',')}&fields[prediction]=arrival_time,departure_time,stop_sequence,status,schedule_relationship,trip,stop,vehicle`)
	predictions.data.push(...j.data)
}
// drop the API's self links: a third of the file, and unused
const strip = (o) => (Array.isArray(o) ? o.map(strip) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'links').map(([k, v]) => [k, strip(v)])) : o)
writeFileSync('public/snapshot.json', JSON.stringify(strip({ at, vehicles: { data: vehicles.data, included: vehicles.included }, predictions })))
console.log(`${vehicles.data.length} vehicles, ${predictions.data.length} predictions for ${trips.length} trains, at ${new Date(at).toISOString()}`)
