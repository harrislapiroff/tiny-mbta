// All GLSL for the map. Tiles are rendered once into a cache with these, then composited every frame.
import { SUN } from './config.js'

const f = (x) => x.toFixed(6)
export const COMMON = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
const vec3 SUN = vec3(${f(SUN[0])}, ${f(SUN[1])}, ${f(SUN[2])});
uniform vec3 uBlock;      // block origin relative to the reference point
uniform vec3 uProj;       // clip scale: x, y, depth
uniform float uDepthOff;  // reference depth minus mid depth
uniform vec2 uCenter;     // tile centre offset in (u, v) from the reference point
uniform mat4 uLight;      // relative position -> light clip
uniform vec3 uRef;        // reference point in world metres
uniform float uPpm;       // device pixels per metre in the target
uniform vec4 uCam;        // the camera (see camera.js): screen right on the ground (x, y), sin and cos of the elevation
#define SN uCam.z
#define CS uCam.w
// ground coordinates across the view (a) and away from the viewer (b)
vec2 viewAB(vec2 p) { return vec2(dot(p, uCam.xy), dot(p, vec2(-uCam.y, uCam.x))); }
vec4 projectRel(vec3 pr) {
	vec2 ab = viewAB(pr.xy);
	float u = ab.x - uCenter.x, v = ab.y * SN + pr.z * CS - uCenter.y, d = ab.y * CS - pr.z * SN + uDepthOff;
	return vec4(u * uProj.x, v * uProj.y, d * uProj.z, 1.0);
}
`

const LIGHTING = /* glsl */ `
uniform highp sampler2D uShadow;
uniform float uShadowOn;
uniform vec2 uShadowTexel;
in vec4 vLight;
float unpackD(vec4 c) { return dot(c.rgb, vec3(1.0, 1.0 / 255.0, 1.0 / 65025.0)); }
float sampleD(vec2 uv) { return unpackD(texture(uShadow, uv)); }
float cmp(vec2 uv, float z) {
	// bilinear PCF over the four nearest texels
	vec2 st = uv / uShadowTexel - 0.5;
	vec2 f = fract(st);
	vec2 b = (floor(st) + 0.5) * uShadowTexel;
	float a = step(z, sampleD(b));
	float c = step(z, sampleD(b + vec2(uShadowTexel.x, 0.0)));
	float d = step(z, sampleD(b + vec2(0.0, uShadowTexel.y)));
	float e = step(z, sampleD(b + uShadowTexel));
	return mix(mix(a, c, f.x), mix(d, e, f.x), f.y);
}
float shadowAt(vec4 lc, float bias) {
	if (uShadowOn < 0.5) return 1.0;
	vec3 p = lc.xyz / lc.w * 0.5 + 0.5;
	if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z > 1.0) return 1.0;
	float z = p.z - bias;
	vec2 t = uShadowTexel;
	float s = cmp(p.xy, z) * 2.0;
	s += cmp(p.xy + vec2(1.3, 0.4) * t, z);
	s += cmp(p.xy + vec2(-1.3, -0.4) * t, z);
	s += cmp(p.xy + vec2(-0.4, 1.3) * t, z);
	s += cmp(p.xy + vec2(0.4, -1.3) * t, z);
	return s / 6.0;
}
vec3 light(vec3 n, float sh) {
	float ndl = max(dot(n, SUN), 0.0);
	vec3 sky = vec3(0.56, 0.60, 0.71), bounce = vec3(0.60, 0.56, 0.52);
	vec3 amb = mix(bounce, sky, n.z * 0.5 + 0.5);
	return amb + vec3(1.0, 0.95, 0.85) * 0.74 * ndl * sh;
}
vec4 packD(float d) { vec3 e = fract(d * vec3(1.0, 255.0, 65025.0)); e.xy -= e.yz / 255.0; return vec4(e, 1.0); }
float hash12(vec2 p) {
	vec3 p3 = fract(vec3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oEmit;
`

// ---------------------------------------------------------------- ground polygons
export const GROUND_VS = COMMON + /* glsl */ `
in vec3 aPos;
out vec4 vLight;
out vec2 vWorld;
flat out int vCls;
void main() {
	vCls = int(aPos.z + 0.5);
	vec3 pr = vec3(aPos.xy, 0.0) + uBlock;
	vWorld = pr.xy + uRef.xy;
	vLight = uLight * vec4(pr, 1.0);
	gl_Position = projectRel(pr);
}`
export const GROUND_FS = COMMON + LIGHTING + /* glsl */ `
uniform vec3 uGColor[26];
uniform vec2 uGStyle[26]; // noise, kind (0 plain, 1 water, 2 pitch, 3 wood, 4 grass)
in vec2 vWorld;
flat in int vCls;
void main() {
	vec3 c = uGColor[vCls];
	float uNoise = uGStyle[vCls].x;
	int uKind = int(uGStyle[vCls].y);
	float big = vnoise(vWorld / 70.0) - 0.5, mid = vnoise(vWorld / 14.0) - 0.5, fine = vnoise(vWorld / 2.3) - 0.5;
	float detail = clamp((uPpm - 0.6) / 2.0, 0.0, 1.0);
	c *= 1.0 + uNoise * (big * 1.0 + mid * 0.7 + fine * 0.5 * detail);
	if (uKind == 1) {
		float w = vnoise(vec2(vWorld.x / 9.0, vWorld.y / 2.2)) - 0.5;
		c *= 1.0 + 0.05 * w * detail;
	} else if (uKind == 2) {
		c *= 1.0 + 0.05 * (step(0.5, fract(vWorld.x / 9.0)) - 0.5);
	} else if (uKind == 3) {
		c *= 1.0 - 0.12 * smoothstep(0.35, 0.7, vnoise(vWorld / 6.0));
	}
	float sh = shadowAt(vLight, 0.0006);
	oColor = vec4(c * light(vec3(0, 0, 1), sh) / 1.02, 1.0);
	oEmit = vec4(0.0);
}`

// ---------------------------------------------------------------- roads, rails, paths: one capsule per segment
export const LINE_VS = COMMON + /* glsl */ `
in vec2 aCorner;           // x: 0 at A, 1 at B; y: side -1/1
in vec3 iA;
in vec3 iB;
in float iD0;
in float iCls;
in vec3 iJ;                 // xy: along-distances between which lane markings are drawn (clear of junctions)
                           // z: on one side of a divided road, half the distance to the other (+ if on the left)
uniform vec4 uStyle[24];   // casing width, fill width, kind, min px
uniform int uMode;         // 0 casing, 1 fill, 2 shadow
out vec4 vLight;
out vec4 vSeg;             // s (across), t (along), len, half width
out float vD;
flat out int vCls;
flat out int vKind;
flat out int vCaps;
flat out int vFlags;
flat out vec3 vJ;
void main() {
	vJ = iJ;
	vFlags = int(mod(floor(iCls / 256.0), 256.0));
	int cls = int(mod(iCls, 256.0));
	vCaps = int(floor(iCls / 65536.0));
	vec4 st = uStyle[cls];
	float w = uMode == 0 ? st.x : st.y;
	vCls = cls;
	vKind = int(st.z);
	if (w <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
	w = max(w, st.w / max(uPpm, 1e-3));
	vec2 d = iB.xy - iA.xy;
	float len = length(d);
	vec2 dir = len > 1e-4 ? d / len : vec2(1, 0);
	vec2 nrm = vec2(-dir.y, dir.x);
	float h = w * 0.5 + 1.0 / max(uPpm, 1e-3);
	float t = aCorner.x < 0.5 ? -h : len + h;
	vec3 base = aCorner.x < 0.5 ? iA : iB;
	// The quad overhangs both ends by h (room for caps and antialiasing). On a bridge the overhang must carry on up
	// or down the slope: left level, it flattens the whole segment, and since the casing overhangs further than
	// the fill, steep ramps came out as bars of casing showing through the roadway.
	bool bridge = (vFlags & 1) == 1;
	float along = aCorner.x < 0.5 ? -h : h;
	float rise = bridge && len > 1e-3 ? along * (iB.z - iA.z) / len : 0.0;
	vec3 p = base + vec3(dir * along + nrm * aCorner.y * h, rise + (uMode == 1 && bridge ? 0.12 : 0.0));
	vSeg = vec4(aCorner.y * h, t, len, w * 0.5);
	vD = iD0 + t;
	vec3 pr = p + uBlock;
	vLight = uLight * vec4(pr + vec3(0.0, 0.0, 0.6), 1.0);
	gl_Position = uMode == 2 ? uLight * vec4(pr, 1.0) : projectRel(pr);
}`
export const LINE_FS = COMMON + LIGHTING + /* glsl */ `
uniform vec3 uFill[24];
uniform vec3 uCasing[24];
uniform float uMark[24];
uniform int uMode;
in vec4 vSeg;
in float vD;
flat in int vCls;
flat in int vKind;
flat in int vCaps;
flat in int vFlags;
flat in vec3 vJ;
float band(float x, float a, float b, float aa) { return smoothstep(a - aa, a + aa, x) * (1.0 - smoothstep(b - aa, b + aa, x)); }
void main() {
	float s = vSeg.x, t = vSeg.y, len = vSeg.z, hw = vSeg.w;
	if ((t < 0.0 && (vCaps & 1) == 0) || (t > len && (vCaps & 2) == 0)) discard;
	float d = t < 0.0 ? length(vec2(t, s)) : t > len ? length(vec2(t - len, s)) : abs(s);
	float px = 1.0 / max(uPpm, 1e-3);
	float cov = clamp((hw - d) / px + 0.5, 0.0, 1.0);
	if (cov <= 0.0) discard;
	if (uMode == 2) { oColor = packD(gl_FragCoord.z); oEmit = vec4(0.0); return; }
	vec3 c = uMode == 0 ? uCasing[vCls] : uFill[vCls];
	float as = abs(s);
	float detail = clamp((uPpm - 1.2) / 2.0, 0.0, 1.0);
	float aa = px * 0.7;
	if (uMode == 1) {
		if (vKind == 0) {
			// asphalt grain
			c *= 1.0 + 0.05 * (hash12(floor(vec2(vD, s) * 3.0)) - 0.5) * detail;
			// Road markings. s is metres left of the centre line, vD metres along the road.
			int mark = int(uMark[vCls]);
			const float LW = 0.09;                                      // half the width of a painted line
			float open = step(vJ.x, vD) * step(vD, vJ.y);              // not inside a junction
			if ((vCaps & 16) != 0) open = 0.0;                         // too short a piece of road to stripe
			float dash = band(fract(vD / 9.0) * 9.0, 0.5, 3.5, aa);    // 3 m of line, 6 m of gap
			float white = 0.0, yellow = 0.0;
			// One-way roads run A to B. A yellow line down the left edge, or along the median if this is one side
			// of a divided road, then lanes counted out from it.
			bool oneway = (vFlags & 8) != 0;
			if (oneway && mark >= 1) {
				// q: metres toward the yellow line's side. The two sides of a divided road are drawn overlapping,
				// so nothing is painted past halfway to the other one.
				float q = vJ.z < 0.0 ? -s : s;
				float ym = vJ.z != 0.0 ? min(abs(vJ.z) - 0.3, hw - 0.5) : hw - 0.5;
				float rel = ym - q;
				// (the yellow line is for divided roads and highways; an ordinary one-way street just has lanes)
				yellow = band(rel, -LW, LW, aa) * (vJ.z != 0.0 || mark == 4 ? 1.0 : 0.0);
				float lane = 3.4;
				float k = floor(rel / lane + 0.5);
				float room = ym + hw - (mark == 4 ? 0.9 : 2.6);          // (streets keep a parking lane at the kerb)
				white = band(abs(rel - k * lane), -1.0, LW, aa) * dash * step(0.5, k) * step(k * lane, room - 2.6);
				if (mark == 4) white = max(white, band(q, -hw + 0.5 - LW, -hw + 0.5 + LW, aa));
			} else if (mark >= 1) {
				// two-way: a double yellow line down the middle
				yellow = band(as, 0.07, 0.07 + 2.0 * LW, aa);
				if (mark >= 3) white = band(as, 3.3 - LW, 3.3 + LW, aa) * dash;
				if (mark == 2) white = band(as, hw - 2.4 - LW, hw - 2.4 + LW, aa);
			}
			white *= open; yellow *= open;
			// stop lines (on the side that approaches the junction) and ladder crosswalks beyond them
			float bars = band(fract(s / 1.2) * 1.2, 0.3, 0.9, aa) * step(as, hw - 0.25);
			float inLane = step(as, hw - 0.3);
			// (the stop line spans whichever side traffic arrives on: the right, or all of a one-way road)
			float toB = oneway ? 1.0 : step(s, 0.0), toA = oneway ? 0.0 : step(0.0, s);
			if ((vCaps & 8) != 0) {
				white = max(white, band(vD, vJ.y, vJ.y + 0.45, aa) * toB * inLane);
				white = max(white, band(vD, vJ.y + 1.5, vJ.y + 3.9, aa) * bars);
			}
			if ((vCaps & 4) != 0) {
				white = max(white, band(vD, vJ.x - 0.45, vJ.x, aa) * toA * inLane);
				white = max(white, band(vD, vJ.x - 3.9, vJ.x - 1.5, aa) * bars);
			}
			c = mix(c, vec3(0.93, 0.76, 0.26), yellow * detail * 0.9);
			c = mix(c, vec3(0.93, 0.93, 0.9), white * detail * 0.88);
		} else if (vKind == 1) {
			vec3 ballast = c;
			float sleeper = band(fract(vD / 0.68) * 0.68, 0.0, 0.26, aa) * step(as, 1.3);
			c = mix(ballast, vec3(0.42, 0.35, 0.3), sleeper * detail);
			float rail = band(as, 0.66, 0.79, aa);
			c = mix(c, vec3(0.78, 0.79, 0.8), rail * smoothstep(1.5, 4.0, uPpm));
		} else if (vKind == 4) {
			if (hw > 15.0) {
				float m = band(as, hw - 1.6, hw - 0.8, aa) + step(as, 0.5) * step(fract(vD / 60.0), 0.5);
				c = mix(c, vec3(0.92), clamp(m, 0.0, 1.0) * 0.9);
			} else {
				c = mix(c, vec3(0.92, 0.78, 0.25), band(as, 0.0, 0.18, aa));
			}
		} else if (vKind == 5) {
			c = mix(c, vec3(0.95, 0.82, 0.25), band(as, hw - 0.4, hw, aa) * detail);
		} else if (vKind == 3) {
			c *= 1.0 + 0.04 * (vnoise(vec2(vD, s) * 1.5) - 0.5);
		}
	} else if (vKind == 0) {
		// sidewalk slabs and kerb
		float slab = band(fract(vD / 1.6) * 1.6, 0.0, 0.05, aa) * detail;
		c *= 1.0 - 0.05 * slab;
		c *= 1.0 - 0.12 * band(as, hw - 0.25, hw, aa) * 0.0;
	}
	float sh = shadowAt(vLight, 0.0008);
	oColor = vec4(c * light(vec3(0, 0, 1), sh) / 1.02, cov);
	oEmit = vec4(0.0);
}`

// ---------------------------------------------------------------- buildings, bridges, rooftop plant
export const MESH_VS = COMMON + /* glsl */ `
in vec3 aPos;
in vec4 aNrm;      // xyz normal, w material
in vec4 aCol;      // rgb, a random
in vec2 aUV;       // decimetres: along wall, height
out vec4 vLight;
out vec3 vN;
out vec3 vCol;
out vec2 vUV;
out vec2 vWorld;
flat out int vMat;
flat out float vRnd;
uniform int uShadowPass;
void main() {
	vec3 pr = aPos + uBlock;
	vN = aNrm.xyz;
	vMat = int(aNrm.w * 127.0 + 0.5);
	vCol = aCol.rgb;
	vRnd = aCol.a;
	vUV = aUV / 10.0;
	vWorld = pr.xy + uRef.xy;
	vLight = uLight * vec4(pr + vN * 0.08, 1.0);
	gl_Position = uShadowPass == 1 ? uLight * vec4(pr, 1.0) : projectRel(pr);
}`
export const MESH_FS = COMMON + LIGHTING + /* glsl */ `
in vec3 vN;
in vec3 vCol;
in vec2 vUV;
in vec2 vWorld;
flat in int vMat;
flat in float vRnd;
uniform int uShadowPass;
void main() {
	if (uShadowPass == 1) { oColor = packD(gl_FragCoord.z); oEmit = vec4(0.0); return; }
	vec3 n = normalize(vN);
	vec3 c = vCol;
	float emit = 0.0;
	float detail = clamp((uPpm - 0.9) / 1.6, 0.0, 1.0);
	float px = 1.0 / max(uPpm, 1e-3);
	int mat = vMat;
	if (mat == 5) {
		// a terrace of row houses: every house a little different, a few in brownstone or painted
		float r5 = hash12(vec2(floor(vUV.x / 6.2), vRnd * 91.0));
		c *= mix(0.84, 1.1, hash12(vec2(floor(vUV.x / 6.2), 3.0 + vRnd * 17.0)));
		if (r5 < 0.18) c = mix(c, vec3(0.55, 0.38, 0.30), 0.6);
		else if (r5 < 0.26) c = mix(c, vec3(0.86, 0.81, 0.71), 0.75);
		mat = 1;
	}
	if (mat == 1 || mat == 2) {
		float z = vUV.y;
		// a little grime at the base, a lighter cornice at the top of each floor
		c *= mix(0.84, 1.0, smoothstep(0.0, 3.5, z));
		float floorH = mat == 2 ? 3.9 : 3.3;
		float fl = floor(z / floorH);
		float fz = z - fl * floorH;
		float win = 0.0;
		vec2 cell;
		if (mat == 2) {
			float glass = smoothstep(0.85 - px, 0.85 + px, fz) * (1.0 - smoothstep(floorH - 0.25 - px, floorH - 0.25 + px, fz));
			float mull = abs(fract(vUV.x / 1.55) - 0.5) * 1.55;
			win = glass * smoothstep(0.04, 0.04 + px, mull);
			cell = vec2(floor(vUV.x / 6.2), fl);
		} else {
			float sp = 2.7;
			float wx = abs(fract(vUV.x / sp) - 0.5) * sp;
			win = (1.0 - smoothstep(0.62 - px * 0.7, 0.62 + px * 0.7, wx)) * smoothstep(0.95 - px, 0.95 + px, fz) * (1.0 - smoothstep(2.55 - px, 2.55 + px, fz));
			win *= step(1.0, z);
			cell = vec2(floor(vUV.x / sp), fl);
		}
		float r = hash12(cell + vRnd * 113.0);
		vec3 glassCol = mix(vec3(0.27, 0.33, 0.41), vec3(0.55, 0.65, 0.76), clamp(0.25 + 0.5 * n.x * -0.5 + r * 0.25, 0.0, 1.0));
		c = mix(c, glassCol, win * detail * (mat == 2 ? 0.8 : 0.72));
		emit = win * step(r, 0.36 + 0.2 * vRnd) * (0.55 + 0.45 * hash12(cell.yx + 7.0));
		// far out, windows are smaller than a pixel: glow with their average instead
		vec2 big = floor(vec2(vUV.x / 2.7, z / (mat == 2 ? 3.9 : 3.3)));
		float far = step(0.7 - 0.15 * vRnd, hash12(big + vRnd * 31.0)) * 0.3 * step(1.0, z) * (1.0 - smoothstep(-0.2, 0.6, n.z));
		emit = mix(far, emit, detail);
	} else if (mat == 4) {
		// shingle courses
		float course = abs(fract(dot(vWorld, normalize(n.xy + 1e-4)) / 0.55) - 0.5);
		c *= 1.0 - 0.06 * smoothstep(0.3, 0.5, course) * detail;
		c *= 0.94 + 0.12 * vnoise(vWorld / 3.0);
	} else if (mat == 0) {
		c *= 0.96 + 0.08 * vnoise(vWorld / 4.0);
		// plain walls (churches, towers, parapets): faint courses of stone and a little grime at the foot
		if (abs(n.z) < 0.5) {
			c *= 1.0 - 0.05 * detail * smoothstep(0.38, 0.5, abs(fract(vUV.y / 0.7) - 0.5));
			c *= mix(0.88, 1.0, smoothstep(0.0, 3.0, vUV.y));
		}
	} else if (mat == 3) {
		c *= mix(0.8, 1.0, smoothstep(0.0, 2.5, vUV.y));
	}
	float sh = shadowAt(vLight, 0.0005);
	vec3 L = light(n, sh);
	// soft wrap so shaded walls keep some form
	oColor = vec4(c * L / 1.02, 1.0);
	oEmit = vec4(emit, 0.0, 0.0, 0.0);
}`

// ---------------------------------------------------------------- trees: lit sphere impostors with leafy edges
export const TREE_VS = COMMON + /* glsl */ `
in vec4 iTree; // x, y, radius, kind + random
uniform int uShadowPass;
uniform float uShadowPpm;
out vec4 vLight;
out vec3 vCenter;
out float vR;
out float vKindR;
void main() {
	float r = iTree.z * 1.05;
	float trunk = 1.4 + r * 0.6;
	vec3 pr = vec3(iTree.xy, trunk + r) + uBlock;
	vCenter = pr;
	vR = r;
	vKindR = iTree.w;
	vLight = uLight * vec4(pr, 1.0);
	if (uShadowPass == 1) {
		gl_Position = uLight * vec4(pr, 1.0);
		gl_PointSize = max(1.0, 2.0 * r * uShadowPpm);
	} else {
		gl_Position = projectRel(pr);
		gl_PointSize = max(1.5, 2.0 * r * uPpm * 1.06);
	}
}`
export const TREE_FS = COMMON + LIGHTING + /* glsl */ `
in vec3 vCenter;
in float vR;
in float vKindR;
uniform int uShadowPass;
void main() {
	vec2 pc = gl_PointCoord * 2.0 - 1.0;
	pc.y = -pc.y;
	float kind = floor(vKindR), rnd = fract(vKindR);
	float ang = atan(pc.y, pc.x);
	float lobes = 0.88 + 0.07 * sin(ang * 5.0 + rnd * 20.0) + 0.05 * sin(ang * 9.0 + rnd * 7.0);
	float rr = length(pc) / lobes;
	float px = 2.0 / max(2.0 * vR * uPpm, 1.0);
	float cov = clamp((1.0 - rr) / px + 0.5, 0.0, 1.0);
	if (uShadowPass == 1) { if (rr > 1.0) discard; oColor = packD(gl_FragCoord.z); oEmit = vec4(0.0); gl_FragDepth = gl_FragCoord.z; return; }
	if (cov <= 0.0) discard;
	float nz = sqrt(max(0.0, 1.0 - min(rr, 1.0) * min(rr, 1.0)));
	// view space -> world: right (r, 0), up (f·SN, CS), toward the camera (−f·CS, SN)
	vec2 r = uCam.xy, fw = vec2(-uCam.y, uCam.x);
	vec3 n = normalize(vec3(r * pc.x + fw * (pc.y * SN - nz * CS), pc.y * CS + nz * SN));
	// clumpy leaves
	float leaf = vnoise(pc * 3.2 + rnd * 40.0) - 0.5;
	n = normalize(n + vec3(leaf * 0.5, leaf * 0.35, 0.0));
	vec3 base = kind < 0.5 ? vec3(0.33, 0.52, 0.27) : kind < 1.5 ? vec3(0.40, 0.60, 0.30) : kind < 2.5 ? vec3(0.50, 0.58, 0.32) : vec3(0.43, 0.62, 0.31);
	base *= 0.86 + 0.28 * rnd;
	vec3 wp = vCenter + n * vR;
	vec4 lc = uLight * vec4(wp, 1.0);
	float sh = shadowAt(lc, 0.0012);
	vec3 c = base * light(n, sh) * (0.8 + 0.3 * smoothstep(-0.6, 0.8, n.z));
	oColor = vec4(c, cov);
	oEmit = vec4(0.0);
	float d = (viewAB(vCenter.xy).y * CS - vCenter.z * SN + uDepthOff - nz * vR) * uProj.z;
	gl_FragDepth = d * 0.5 + 0.5;
}`

// ---------------------------------------------------------------- night lights (into the emissive target only)
// Street lights, drawn twice: uPart 0 the pool of light on the ground below each lamp, 1 the lamp itself.
// iGlow: x, y and ground height of the spot under the lamp, and the lamp's height above it.
export const GLOW_VS = COMMON + /* glsl */ `
in vec4 iGlow;
uniform int uPart;
out float vR;
out float vZ;
void main() {
	float h = iGlow.w;
	if (uPart == 0) {
		// the pool: a disc on the ground, a little wider than the lamp is high
		vR = h * 1.3;
		gl_Position = projectRel(vec3(iGlow.xy, iGlow.z) + uBlock);
		gl_PointSize = max(2.0, 2.0 * vR * uPpm);
	} else {
		// the lamp: a bright point with a small halo, nudged towards the camera so its own housing doesn't hide it
		vR = 1.0;
		gl_Position = projectRel(vec3(iGlow.xy, iGlow.z + h) + uBlock);
		gl_Position.z -= 1.2 * uProj.z;
		gl_PointSize = max(3.0, 2.0 * vR * uPpm);
	}
	vZ = gl_Position.z;
}`
export const GLOW_FS = COMMON + /* glsl */ `
layout(location = 0) out vec4 oColor;
layout(location = 1) out vec4 oEmit;
uniform int uPart;
in float vR;
in float vZ;
void main() {
	vec2 pc = gl_PointCoord * 2.0 - 1.0;
	pc.y = -pc.y;
	oColor = vec4(0.0);
	if (uPart == 0) {
		// screen offset (metres) -> offset on the ground: across the view, and away from the viewer
		vec2 g = vec2(pc.x, pc.y / max(SN, 0.05)) * vR;
		float q = dot(g, g) / (vR * vR);
		if (q > 1.0) discard;
		// a lamp at height h lights the ground at distance d as h^3 / (h^2 + d^2)^1.5, faded out at the edge
		float h = vR / 1.3;
		float k = h * h / (h * h + dot(g, g));
		float e = k * sqrt(k) * (1.0 - q) * (1.0 - q);
		oEmit = vec4(e * 0.42, 0.0, 0.0, 0.0);
		// the depth of the ground at this point, so buildings in front hide the light
		gl_FragDepth = (vZ + (g.y * CS - 0.15) * uProj.z) * 0.5 + 0.5;
	} else {
		float r = length(pc);
		if (r > 1.0) discard;
		float px = 1.0 / max(vR * uPpm, 1.0);
		float core = 1.0 - smoothstep(0.2, 0.2 + 2.0 * px, r);
		float halo = (1.0 - r) * (1.0 - r);
		oEmit = vec4(core * 0.9 + halo * 0.3, 0.0, 0.0, 0.0);
		gl_FragDepth = vZ * 0.5 + 0.5;
	}
}`

// ---------------------------------------------------------------- composite cached tiles onto the screen
export const COMP_VS = /* glsl */ `#version 300 es
precision highp float;
in vec2 aCorner;
uniform vec4 uWorld;  // plane (u, v) of the tile: u0, v0, u1, v1
uniform vec4 uView;   // plane centre of the screen (u, v), clip units per metre (x, y)
uniform mat2 uDisp;   // plane -> displayed plane, while the camera turns (see camera.js transition())
out vec2 vUV;
out vec2 vUVW;
void main() {
	vUV = aCorner;
	vUVW = mix(uWorld.xy, uWorld.zw, aCorner);
	gl_Position = vec4(uDisp * (vUVW - uView.xy) * uView.zw, 0.0, 1.0);
}`
export const COMP_FS = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uColor;
uniform sampler2D uEmit;
uniform highp sampler2D uDepth;
uniform float uHasDepth;
uniform vec3 uTint;
uniform vec3 uFog;
uniform float uNight;
uniform vec4 uBounds;  // x0, y0, x1, y1 of the map, in world metres
uniform vec4 uCam;     // as in COMMON
uniform vec2 uDepthMap; // ground depth = (v / SN) * CS: clip z = v * a + b
in vec2 vUV;
in vec2 vUVW;
out vec4 o;
void main() {
	vec3 c = texture(uColor, vUV).rgb;
	float e = texture(uEmit, vUV).r;
	vec3 col = c * uTint + e * vec3(1.0, 0.78, 0.47) * uNight * 1.35;
	// fade out at the edges of the model (measured on the ground, whichever way the camera faces)
	vec2 r = uCam.xy, fw = vec2(-uCam.y, uCam.x);
	vec2 g = r * vUVW.x + fw * (vUVW.y / uCam.z);
	vec2 dl = g - uBounds.xy, dh = uBounds.zw - g;
	float edge = min(min(dl.x, dh.x), min(dl.y, dh.y));
	float k = smoothstep(0.0, 900.0, edge);
	col = mix(uFog, col, k);
	o = vec4(col, 1.0);
	if (uHasDepth > 0.5) gl_FragDepth = texture(uDepth, vUV).r;
	else gl_FragDepth = (vUVW.y * uDepthMap.x + uDepthMap.y) * 0.5 + 0.5;
}`
