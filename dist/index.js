import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useHeroAnimationFrame, loadGoogleFont, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Water Ripple Headline — the headline lives on the water.

   What you see
     A low cinematic camera looks across a dark, moonlit pool. The hero
     copy is rendered into a Canvas2D texture and printed onto the water
     as the surface's albedo. A tessellated water plane (200×100 quads)
     is displaced in the vertex shader by a stack of analytic Gerstner
     waves plus pointer-driven Gaussian wakes; the fragment samples the
     text texture with UVs offset by the surface gradient — that gives
     the visible "letters bending as the wave passes through them"
     refraction without a real second render pass. The CTA emits a
     single one-shot expanding wavefront from its world position when
     hovered.

   Physics statement
     • Surface height field is a stack of 4 Gerstner waves
       (Tessendorf 2001, simplified): h_i = a_i · cos(k·(d·p) − c·t),
       with deep-water phase speed c = sqrt(g/k). 4 directions, 4
       wavelengths cascading by ~0.6× keep crisp tips on top of long
       swells without aliasing the tessellation.
     • Pointer ripples are catalog-mandated SINGLE-WAVEFRONT Gaussian
       rings expanding at constant phase speed:
         ring = exp(−((d − age·c) / width)²)
       NOT concentric sin trains (those would produce bullseyes).
     • Refraction of the text is fake-but-physically-motivated: at a
       given fragment we have ∂h/∂x and ∂h/∂y (the surface gradient,
       equal to the slope of the height field). For a thin sheet of
       water above a flat printed bottom, Snell's law approximates to a
       lateral UV offset proportional to the surface slope. We offset
       the texture UV by k·(∂h/∂x, ∂h/∂y) — letters appear to bend.
     • Specular highlight is Blinn-Phong against a fixed moonlight
       direction, F0=0.02 Schlick Fresnel modulates reflected sky vs
       refracted body.

   Ring buffer sizing
     EMISSION_SPACING is 0.025 in plane-XY (the same unit-square the
     plane spans). RIPPLE_MAX_AGE is 4.0 s; with a wavefront speed of
     ~0.35 plane-units/s a ring travels at most ~1.4 plane-units before
     fade-out, so we need 1.4 / 0.025 ≈ 56 slots for a continuous wake
     at any speed. We allocate 64 slots — head room without burning
     uniform space.

   Reduced motion
     useHeroAnimationFrame already pauses offscreen / when the tab is
     hidden. When reducedMotion is true we additionally zero waveSpeed
     and skip ripple emission — the surface freezes into a still-water
     mirror that still refracts the text via the static base waves at
     amplitude 0.

   Coordinate spaces
     • clip      — vertex output, [-1..1]² (post-perspective).
     • plane     — water plane local XY, [-0.5..0.5]² (square unit, we
                   stretch on the JS side to render an aspect-correct
                   rectangle). Z is the wave displacement.
     • textUV    — text atlas [0..1]², (0,0) is the top-left corner of
                   the printed bitmap. Plane.y = -0.5 maps to textUV.y=0
                   (the FRAGMENT shader flips Y because the Canvas2D
                   uploaded with the default UNPACK_FLIP_Y so we want
                   no double flip).
     • u_input   — wrapper-supplied pointer in 0..1, top-left origin.
                   JS converts to plane-XY (Y flipped) once per frame.
     • ripple.xy — stored in plane-XY (same space as the wave math).

   References
     • Tessendorf 2001, "Simulating Ocean Water" (Gerstner).
     • iq's water shadertoys for single-wavefront Gaussian rings.
     • CrazyGL hero-water-surface (same wake + finger-press algorithm
       reused; this hero adds tessellated PlaneGeometry vertex
       displacement + a printed text texture).
   ───────────────────────────────────────────────────────────────────────── */
const MAX_RIPPLES = 64;
// Pointer-travel spacing for wake emission, in plane-XY units. See the
// "Ring buffer sizing" comment above for the math.
const EMISSION_SPACING = 0.025;
const RIPPLE_MAX_AGE = 4.0;
// Tessellation. 200×100 quads = ~60k vertices — well within budget on
// integrated GPUs; the vertex displacement cost dominates here, not the
// fragment shader.
const PLANE_SEGMENTS_X = 200;
const PLANE_SEGMENTS_Y = 100;
// Text atlas size. 2:1 aspect matches the plane's aspect so the printed
// letters keep their proportions when stretched onto the surface.
const TEXT_TEX_W = 1024;
const TEXT_TEX_H = 512;
const VERT = `#version 300 es
precision highp float;

// Coordinate spaces in this shader:
//   a_position   - plane-XY in [-0.5..0.5]², input attribute
//   a_uv         - plane local UV in [0..1]², input attribute
//   v_planeXY    - passes plane-XY through to fragment
//   v_height     - displaced Z, used by fragment for AO / wet darkening
//   v_grad       - 2D surface gradient (slope) at the vertex, used for
//                  refraction UV offset in the fragment
//   v_normal     - world-space normal computed analytically from the
//                  same gradient (cheap; no cross-product per vertex)
//   gl_Position  - clip space, set via u_proj * u_view * (plane + lift)
// Reference: Tessendorf 2001 simplified Gerstner stack.

in vec2 a_position;
in vec2 a_uv;

uniform mat4  u_proj;
uniform mat4  u_view;
uniform float u_time;
uniform float u_speed;
uniform float u_amp;
uniform float u_aspect;
uniform float u_rippleStrength;
uniform float u_rippleDecay;
uniform float u_surfaceY;     // world-space vertical offset of water plane
uniform float u_surfaceZ;     // world-space Z (depth) offset of water plane
// each ripple = (planeX, planeY, startTime, intensity)
uniform vec4  u_ripples[${MAX_RIPPLES}];

out vec2 v_planeXY;
out vec2 v_uv;
out float v_height;
out vec2 v_grad;
out vec3 v_worldPos;

const float TAU = 6.2831853;

// Single Gerstner wave returning (xDisp, yDisp, height). The horizontal
// displacement is what gives the trochoidal silhouette; we include it
// to keep the wave shape true but feed only the lateral X to the
// gradient (the printed-text refraction reads laterally on the surface).
vec3 gerstner(vec2 p, vec2 dir, float wavelength, float steepness, float t) {
	float k = TAU / max(wavelength, 1e-4);
	float c = sqrt(9.81 / k) * 0.18;
	float f = k * (dot(dir, p) - c * t);
	float a = steepness / k;
	return vec3(dir.x * a * sin(f),
	            dir.y * a * sin(f),
	            a * cos(f));
}

// Stacked Gerstner heights, returns just the vertical component. We
// reach for a finite-difference gradient below — cheaper than carrying
// per-wave derivatives in code, and just as accurate at our tessellation.
float baseHeight(vec2 p) {
	float t = u_time * u_speed;
	vec3 w0 = gerstner(p, normalize(vec2( 1.00,  0.35)), 0.80, 0.34, t);
	vec3 w1 = gerstner(p + w0.xy, normalize(vec2(-0.70,  1.00)), 0.50, 0.36, t);
	vec3 w2 = gerstner(p + w0.xy + w1.xy, normalize(vec2( 0.55, -0.90)), 0.32, 0.40, t);
	vec3 w3 = gerstner(p + w0.xy + w1.xy + w2.xy, normalize(vec2(-1.00, -0.30)), 0.20, 0.42, t);
	return w0.z + 0.6 * w1.z + 0.4 * w2.z + 0.25 * w3.z;
}

// Pointer wake — single-wavefront Gaussian rings expanding at constant
// phase speed. exp(-((d - age*c)/width)^2) is the catalog-mandated form;
// concentric sin trains would produce bullseyes.
float wakeHeight(vec2 p) {
	float h = 0.0;
	const float SPEED  = 0.35;     // plane-units per second
	const float WIDTH0 = 0.018;
	const float WIDTH_GROW = 0.012;
	for (int i = 0; i < ${MAX_RIPPLES}; i++) {
		vec4 r = u_ripples[i];
		if (r.w <= 0.0) continue;
		float age = u_time - r.z;
		if (age < 0.0 || age > ${RIPPLE_MAX_AGE.toFixed(1)}) continue;
		float d = length(p - r.xy);
		float front = age * SPEED;
		float width = WIDTH0 + age * WIDTH_GROW;
		float ring = exp(-pow((d - front) / width, 2.0));
		// Damping: viscous decay tied to u_rippleDecay + 1/sqrt(r) spread.
		float amp = exp(-age * (0.7 + 1.0 * u_rippleDecay))
		          * r.w / sqrt(max(d + front, 0.02));
		h += ring * amp * 0.05;
	}
	return h * u_rippleStrength;
}

float surfaceHeight(vec2 p) {
	return (baseHeight(p) + wakeHeight(p)) * u_amp;
}

void main() {
	vec2 p = a_position;

	// Vertical displacement.
	float h = surfaceHeight(p);

	// Finite-difference gradient on the SAME surface — used by the
	// fragment shader to refract the printed text texture, and to build
	// a cheap analytic normal here in the vertex.
	float e = 0.004;
	float hL = surfaceHeight(p - vec2(e, 0.0));
	float hR = surfaceHeight(p + vec2(e, 0.0));
	float hD = surfaceHeight(p - vec2(0.0, e));
	float hU = surfaceHeight(p + vec2(0.0, e));
	v_grad = vec2(hR - hL, hU - hD) / (2.0 * e);
	v_height = h;
	v_planeXY = p;
	v_uv = a_uv;

	// Stretch the plane to canvas aspect on the X axis so circles stay
	// circular in plane-XY math (the ripple distance check is isotropic).
	// World Z = -p.y so plane.y=+0.5 is the FAR/back edge (away from the
	// +Z camera) and plane.y=-0.5 is the NEAR/front edge. This keeps every
	// fragment depth term (which treats planeXY.y=+0.5 as "back") correct.
	// surfaceY / surfaceZ offset the whole plane in world space (customizer).
	vec3 worldPos = vec3(p.x * u_aspect, h + u_surfaceY, -p.y + u_surfaceZ);
	v_worldPos = worldPos;
	gl_Position = u_proj * u_view * vec4(worldPos, 1.0);
}`;
const FRAG = `#version 300 es
precision highp float;

// Coordinate spaces in this shader:
//   v_planeXY  - plane-XY in [-0.5..0.5]²
//   v_uv       - plane UV in [0..1]² (a_uv passthrough)
//   v_grad     - surface gradient (∂h/∂x, ∂h/∂y) at the fragment
//   v_height   - surface height at the fragment
//   v_worldPos - world-space position used for view dir + specular
//   textUV     - text atlas UV. UNPACK_FLIP_Y_WEBGL=FALSE, and the plane UV
//                is authored (uvs.y = 1-v) so the back edge maps to the
//                canvas top — the heading prints upright under the +Z camera.

in vec2 v_planeXY;
in vec2 v_uv;
in vec2 v_grad;
in float v_height;
in vec3 v_worldPos;

out vec4 outColor;

uniform sampler2D u_text;
uniform vec3 u_surfaceColor;
uniform vec3 u_waterTint;
uniform vec3 u_moonlight;
uniform vec3 u_textColor;
uniform float u_textOpacity;
uniform float u_textScale;
uniform float u_specularIntensity;
uniform float u_time;
uniform vec3 u_camPos;
uniform float u_detail;
// Moonlight comes from upper-left in world space.
const vec3 SUN_DIR = vec3(-0.35, 0.78, 0.52);

// High-frequency detail-normal slope. The tessellation only resolves the
// big swells + wakes; the fine "wind chop" that makes water sparkle lives
// here as an analytic slope field summed from a few directional cosines
// (cheap Gerstner-derivative stand-in). Returns a 2D slope in plane-XY.
vec2 detailSlope(vec2 p, float t) {
	vec2 s = vec2(0.0);
	// dir, freq, amp tuned for a calm moonlit chop.
	s += vec2( 0.80, 0.20) * sin(dot(vec2( 0.80, 0.20), p) * 38.0 - t * 1.7) * 0.020;
	s += vec2(-0.30, 0.95) * sin(dot(vec2(-0.30, 0.95), p) * 51.0 + t * 2.1) * 0.015;
	s += vec2( 0.60,-0.80) * sin(dot(vec2( 0.60,-0.80), p) * 73.0 - t * 2.6) * 0.010;
	s += vec2(-0.90,-0.40) * sin(dot(vec2(-0.90,-0.40), p) * 97.0 + t * 3.0) * 0.007;
	return s;
}

void main() {
	// Build the surface normal from the gradient. The Y axis is up in
	// world; the gradient is in plane-XY which maps to world (X, Z).
	// Add the fine analytic chop on top of the tessellated swell gradient so
	// the moon sparkles across the whole surface, not just on big waves.
	vec2 grad = v_grad + detailSlope(v_planeXY, u_time) * u_detail;
	vec3 n = normalize(vec3(-grad.x, 1.0, -grad.y));
	vec3 nSun = normalize(SUN_DIR);

	vec3 viewDir = normalize(u_camPos - v_worldPos);

	// ── Printed text refraction ────────────────────────────────────────
	// Snell-style lateral offset: a thin water sheet above a printed
	// bottom shifts what the viewer sees by ~k · gradient. textScale
	// lets the user push the letters bigger inside the texture without
	// re-rendering the canvas.
	vec2 baseTexUV = (v_uv - 0.5) / max(u_textScale, 0.001) + 0.5;
	vec2 refractedTexUV = baseTexUV + v_grad * 0.6;
	// Per-channel CA — chromatic offset gets stronger with slope. Free
	// rim glow on the letters where the surface tilts.
	float caStrength = length(v_grad) * 0.04;
	float tR = texture(u_text, refractedTexUV + vec2( caStrength, 0.0)).a;
	float tG = texture(u_text, refractedTexUV).a;
	float tB = texture(u_text, refractedTexUV - vec2( caStrength, 0.0)).a;
	vec3 textAlpha3 = vec3(tR, tG, tB);
	float textA = max(max(tR, tG), tB) * u_textOpacity;
	vec3 textRGB = u_textColor * mix(vec3(1.0), textAlpha3, 0.35);

	// ── Water body colour ─────────────────────────────────────────────
	// Depth gradient toward the camera: nearer = more transparent body,
	// farther = deeper water tint.
	float depthBlend = smoothstep(-0.05, 0.55, v_planeXY.y);
	vec3 bodyCol = mix(u_surfaceColor, u_waterTint, depthBlend * 0.6);

	// ── Sky reflection probe (very subtle, just to colour the rim) ─────
	float ndv = clamp(dot(n, viewDir), 0.0, 1.0);
	float fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
	vec3 skyTint = mix(u_waterTint, u_moonlight, 0.35);
	vec3 reflColor = skyTint * (0.7 + 0.3 * n.y);

	// ── Composite text over water ──────────────────────────────────────
	// Letters sit ON the water — over the body color but UNDER the
	// reflection/specular layer so glints still travel over the type.
	vec3 col = mix(bodyCol, textRGB, textA);

	// Fresnel-driven reflection mixes a sky tint at grazing angles.
	col = mix(col, reflColor, fres * 0.55);

	// ── Moon's reflected glitter column ────────────────────────────────
	// On real water the moon throws a shimmering vertical path of light
	// toward the viewer. We centre it on the moon's screen X (slightly
	// left), widen it with distance, and modulate it by the surface tilt
	// so individual facets flash. This is the signature "water" read.
	float colX = v_planeXY.x + 0.18;                 // moon is upper-left
	float colWidth = 0.10 + 0.30 * smoothstep(-0.5, 0.5, v_planeXY.y);
	float column = exp(-pow(colX / colWidth, 2.0));
	float facet = clamp(0.5 + grad.y * 14.0, 0.0, 1.0);   // tilt toward viewer flashes
	col += u_moonlight * column * facet * 0.22;

	// ── Specular moon glint (Blinn-Phong) ──────────────────────────────
	vec3 H = normalize(viewDir + nSun);
	float spec = pow(max(0.0, dot(n, H)), 90.0);
	col += u_moonlight * spec * u_specularIntensity * 0.9;
	// Sharp sparkle highlight — the tiny mirror facets that read as glitter.
	float sparkle = pow(max(0.0, dot(n, H)), 600.0);
	col += u_moonlight * sparkle * u_specularIntensity * 1.6;
	// Soft secondary halo for that "rippling silver" feel.
	float halo = pow(max(0.0, dot(n, H)), 14.0);
	col += u_moonlight * halo * 0.06 * u_specularIntensity;

	// ── Wet darkening in valleys (cheap AO) ────────────────────────────
	float aoH = clamp(0.5 + v_height * 4.0, 0.0, 1.0);
	col *= mix(0.82, 1.0, aoH);

	// ── Distance vignette toward back of the pool ─────────────────────
	float farFade = smoothstep(0.45, 0.55, v_planeXY.y);
	col = mix(col, u_surfaceColor * 0.85, farFade * 0.35);

	// PCG2D hash grain — fract(sin) would produce diagonal stripes in
	// the flat dark water and read instantly as a "shader." This is the
	// catalog-mandated multi-step non-linear hash.
	uvec2 gh = uvec2(gl_FragCoord.xy) ^ uvec2(uint(u_time * 71.41));
	gh = gh * 1664525u + 1013904223u;
	gh.x += gh.y * 1664525u; gh.y += gh.x * 1664525u; gh ^= (gh >> 16u);
	col += (float(gh.x & 0xFFu) / 255.0 - 0.5) * 0.014;

	outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
const SKY_VERT = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
	v_uv = a_position * 0.5 + 0.5;
	gl_Position = vec4(a_position, 0.0, 1.0);
}`;
const SKY_FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform vec3 u_skyTop;
uniform vec3 u_skyBottom;
uniform vec3 u_moonlight;
uniform float u_horizonY;
uniform float u_aspect;       // viewport aspect (w/h) — keeps moon circular
uniform float u_time;
uniform float u_starDensity;
uniform float u_starBrightness;
// Screen-space horizon (NDC y in [0..1], 0=bottom) — pixels with v_uv.y
// below this are inside the water plane silhouette and must NOT receive
// stars or moon. Computed JS-side from the camera tilt + waterSurfaceY.
uniform float u_waterMaskY;

// PCG2D hash — catalog-mandated multi-step non-linear hash (NOT fract(sin)).
// Returns two floats in [0..1).
vec2 pcg2d(uvec2 v) {
	v = v * 1664525u + 1013904223u;
	v.x += v.y * 1664525u;
	v.y += v.x * 1664525u;
	v ^= (v >> 16u);
	v.x += v.y * 1664525u;
	v.y += v.x * 1664525u;
	v ^= (v >> 16u);
	return vec2(v) * (1.0 / 4294967295.0);
}

// Stars: stable cell-hashed points scattered in screen space. Each cell
// holds at most one star whose existence depends on u_starDensity.
// Twinkle = slow sine; colour jitter cycles cool blue / white / warm yellow.
vec3 sampleStars(vec2 uv) {
	if (u_starDensity <= 0.0 || u_starBrightness <= 0.0) return vec3(0.0);
	// Aspect-correct sampling grid so cells stay square on screen.
	vec2 gridUV = vec2(uv.x * u_aspect, uv.y);
	// Multiple frequency layers for size variety. Far stars (small,
	// dense), mid stars (medium), near stars (rare, bright).
	vec3 acc = vec3(0.0);
	for (int layer = 0; layer < 3; layer++) {
		float scale = mix(160.0, 60.0, float(layer) * 0.5);
		float densityBias = mix(1.0, 0.35, float(layer) * 0.5);
		vec2 g = gridUV * scale;
		vec2 cell = floor(g);
		vec2 f = fract(g);
		vec2 h = pcg2d(uvec2(uint(cell.x + 4096.0), uint(cell.y + 4096.0) + uint(layer) * 7919u));
		// Density gate.
		float exists = step(1.0 - u_starDensity * densityBias, h.x);
		// Star position inside cell with margin.
		vec2 starPos = vec2(0.2 + 0.6 * h.y, 0.2 + 0.6 * fract(h.x * 13.37));
		float d = length(f - starPos);
		float size = mix(0.04, 0.10, fract(h.x * 7.0));
		// Bright core + soft glow.
		float core = smoothstep(size, size * 0.2, d);
		float glow = smoothstep(size * 3.5, 0.0, d) * 0.25;
		// Twinkle — slow per-star oscillation.
		float phase = fract(h.x * 9.123 + h.y * 4.567) * 6.2831853;
		float twinkle = 0.55 + 0.45 * sin(u_time * (0.8 + h.y * 1.6) + phase);
		// Colour jitter: pick a tint per star.
		float tintPick = fract(h.x * 31.7);
		vec3 tint;
		if (tintPick < 0.55)      tint = vec3(0.92, 0.96, 1.00); // neutral white
		else if (tintPick < 0.80) tint = vec3(0.78, 0.88, 1.00); // cool blue
		else                      tint = vec3(1.00, 0.92, 0.78); // warm yellow
		acc += tint * (core + glow) * exists * twinkle;
	}
	return acc * u_starBrightness;
}

void main() {
	// v_uv.y goes 0 (bottom) → 1 (top). Vertical gradient with a soft
	// glow band along the horizon. The horizon line itself is hidden
	// below the visible water plane in the perspective render.
	float y = v_uv.y;
	vec3 sky = mix(u_skyBottom, u_skyTop, smoothstep(u_horizonY, 1.0, y));

	// Moon disc upper-left — sampled with aspect-correct distance so it
	// stays perfectly round at any canvas aspect (no more ellipse squish).
	vec2 moonPos = vec2(0.22, 0.78);
	vec2 d2 = (v_uv - moonPos);
	d2.x *= u_aspect;            // square the metric horizontally
	float md = length(d2);
	float moonR = 0.07;
	float moon = smoothstep(moonR, moonR * 0.85, md);
	float moonHalo = smoothstep(0.34, 0.0, md);
	sky = mix(sky, u_moonlight, moon * 0.95);
	sky += u_moonlight * moonHalo * 0.10;

	// Stars — gated to the sky band ABOVE the horizon line. The same
	// u_horizonY uniform that drives the sky gradient transition also
	// drives the star mask, so when the horizon rises the visible star
	// band shrinks and when it drops the stars cover more of the sky.
	// We additionally clip below the actual rendered water silhouette
	// (u_waterMaskY) so stars never bleed through the reflective body
	// even if the horizon slider is set below the water line.
	float aboveHorizon = smoothstep(u_horizonY, u_horizonY + 0.06, y);
	float aboveWater = smoothstep(u_waterMaskY - 0.02, u_waterMaskY + 0.02, y);
	// Fade stars near the moon halo to avoid clutter.
	float moonMask = 1.0 - smoothstep(0.0, 0.32, md);
	vec3 stars = sampleStars(v_uv) * aboveHorizon * aboveWater * (1.0 - moonMask * 0.85);
	sky += stars;

	// Soft horizon glow tinted by the moonlight.
	float glow = smoothstep(u_horizonY + 0.10, u_horizonY, y)
	           * smoothstep(u_horizonY - 0.08, u_horizonY, y);
	sky += u_moonlight * glow * 0.18;

	outColor = vec4(sky, 1.0);
}`;
function parseHex(hex) {
    const h = (hex || '').replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full || '0', 16) || 0;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        console.error('[water-ripple-headline] compile failed:', err);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
function linkProgram(gl, vert, frag) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vert));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, frag));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        const err = gl.getProgramInfoLog(p);
        console.error('[water-ripple-headline] link failed:', err);
        throw new Error(err || 'link failed');
    }
    return p;
}
function mat4Identity() { const m = new Float32Array(16); m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1; return m; }
function perspective(out, fovY, aspect, near, far) {
    const f = 1 / Math.tan(fovY / 2);
    const nf = 1 / (near - far);
    out[0] = f / aspect;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
    out[4] = 0;
    out[5] = f;
    out[6] = 0;
    out[7] = 0;
    out[8] = 0;
    out[9] = 0;
    out[10] = (far + near) * nf;
    out[11] = -1;
    out[12] = 0;
    out[13] = 0;
    out[14] = 2 * far * near * nf;
    out[15] = 0;
}
function lookAt(out, eye, target, up) {
    const [ex, ey, ez] = eye, [tx, ty, tz] = target;
    let zx = ex - tx, zy = ey - ty, zz = ez - tz;
    let zl = Math.hypot(zx, zy, zz) || 1;
    zx /= zl;
    zy /= zl;
    zz /= zl;
    let xx = up[1] * zz - up[2] * zy;
    let xy = up[2] * zx - up[0] * zz;
    let xz = up[0] * zy - up[1] * zx;
    let xl = Math.hypot(xx, xy, xz) || 1;
    xx /= xl;
    xy /= xl;
    xz /= xl;
    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;
    out[0] = xx;
    out[1] = yx;
    out[2] = zx;
    out[3] = 0;
    out[4] = xy;
    out[5] = yy;
    out[6] = zy;
    out[7] = 0;
    out[8] = xz;
    out[9] = yz;
    out[10] = zz;
    out[11] = 0;
    out[12] = -(xx * ex + xy * ey + xz * ez);
    out[13] = -(yx * ex + yy * ey + yz * ez);
    out[14] = -(zx * ex + zy * ey + zz * ez);
    out[15] = 1;
}
/* ─────────────────────────────────────────────────────────────────────────
   Plane geometry — generate once. Position is plane-XY in [-0.5..0.5]²
   with the SAME orientation as the on-screen layout: +Y is into the
   distance, -Y is toward the camera (the foreground of the pool). UV is
   [0..1]² with V=0 at the back (matches text canvas top after the
   UNPACK_FLIP_Y).
   ───────────────────────────────────────────────────────────────────────── */
function buildPlane(segX, segY) {
    const vertsX = segX + 1;
    const vertsY = segY + 1;
    const positions = new Float32Array(vertsX * vertsY * 2);
    const uvs = new Float32Array(vertsX * vertsY * 2);
    for (let y = 0; y < vertsY; y++) {
        for (let x = 0; x < vertsX; x++) {
            const u = x / segX;
            const v = y / segY;
            const i = (y * vertsX + x) * 2;
            positions[i + 0] = u - 0.5;
            positions[i + 1] = v - 0.5;
            uvs[i + 0] = u;
            uvs[i + 1] = 1 - v; // flip V so canvas top → back of pool
        }
    }
    const indices = new Uint32Array(segX * segY * 6);
    let ii = 0;
    for (let y = 0; y < segY; y++) {
        for (let x = 0; x < segX; x++) {
            const a = y * vertsX + x;
            const b = a + 1;
            const c = a + vertsX;
            const d = c + 1;
            indices[ii++] = a;
            indices[ii++] = c;
            indices[ii++] = b;
            indices[ii++] = b;
            indices[ii++] = c;
            indices[ii++] = d;
        }
    }
    return { positions, uvs, indices };
}
/* ─────────────────────────────────────────────────────────────────────────
   Text texture painting. We paint into a fixed 2:1 atlas; the plane
   stretches it to its rendered aspect via the u_aspect uniform. Stroke
   width and shadow are tuned so the letters still read on the water
   after slope refraction perturbs them.
   ───────────────────────────────────────────────────────────────────────── */
function paintTextCanvas(cv, opts) {
    const ctx = cv.getContext('2d');
    if (!ctx)
        return;
    cv.width = TEXT_TEX_W;
    cv.height = TEXT_TEX_H;
    ctx.clearRect(0, 0, TEXT_TEX_W, TEXT_TEX_H);
    const heading = (opts.heading || '').trim();
    if (heading.length === 0)
        return;
    const fallback = 'Playfair Display, Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
    const family = opts.fontFamily && opts.fontFamily !== 'Inherit'
        ? `"${opts.fontFamily}", ${fallback}`
        : fallback;
    // Heading — single-line auto-fit. Start big, shrink to fit. The heading
    // is the sole content printed on the water, so it's vertically centred
    // in the atlas (the plane maps the atlas onto the visible surface band).
    const maxHeadingWidth = TEXT_TEX_W * 0.88;
    let headingSize = 180;
    while (headingSize > 48) {
        ctx.font = `${opts.fontWeight} ${headingSize}px ${family}`;
        const m = ctx.measureText(heading);
        if (m.width <= maxHeadingWidth)
            break;
        headingSize -= 4;
    }
    ctx.font = `${opts.fontWeight} ${headingSize}px ${family}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = opts.color;
    const cx = TEXT_TEX_W * 0.5;
    const cyHeading = TEXT_TEX_H * 0.5;
    // Soft inner shadow so the letters still read when the water swallows
    // some channels through CA.
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = 22;
    ctx.shadowOffsetY = 4;
    ctx.fillText(heading, cx, cyHeading);
    ctx.restore();
}
/* ─────────────────────────────────────────────────────────────────────────
   The inner hero. CrazyGLWrapper handles props/metadata defaults.
   ───────────────────────────────────────────────────────────────────────── */
function WaterRippleHeadlineHero(props) {
    const { size, input, reducedMotion, rootRef, 
    // Content — single-subject typography hero: the heading IS the
    // effect (printed on the water). Subheading + CTA are DOM overlays.
    heading = 'Still as moonlight.', subheading = 'Touch the surface. The letters bend.', 
    // CTA — empty label hides the button.
    ctaLabel = 'Make a wave', onCTAClick = '', 
    // Water
    waveAmplitude = 0.04, waveSpeed = 1, surfaceDetail = 1, surfaceColor = '#0c1626', waterTint = '#1a3a66', specularIntensity = 1.5, moonlightColor = '#cfddff', 
    // Text on water
    textColor = '#e6ecf3', textOpacity = 0.9, textScale = 1, 
    // Pointer
    rippleStrength = 0.7, rippleDecay = 1, 
    // Background
    skyTop = '#06090f', skyBottom = '#1a2a40', horizonY = 0.55, 
    // Camera
    cameraTilt = 16.5, 
    // Surface placement
    surfaceY = -0.25, surfaceZ = 0, 
    // Stars
    starDensity = 0.04, starBrightness = 1, 
    // Typography
    headingFontFamily = 'Playfair Display', headingFontWeight = '800', } = props;
    useHeroReady(props);
    const headingText = (heading || '').trim();
    const subheadingText = (subheading || '').trim();
    const ctaText = (ctaLabel || '').trim();
    const showCta = ctaText.length > 0;
    const canvasRef = React.useRef(null);
    const ctaRef = React.useRef(null);
    const glRef = React.useRef(null);
    const planeProgRef = React.useRef(null);
    const skyProgRef = React.useRef(null);
    const planeVAORef = React.useRef(null);
    const skyVAORef = React.useRef(null);
    const uPlane = React.useRef({});
    const uSky = React.useRef({});
    const planeIndexCountRef = React.useRef(0);
    const textTexRef = React.useRef(null);
    const textCanvasRef = React.useRef(null);
    // Ring buffer of (planeX, planeY, startTime, intensity). Allocate once.
    const ripplesRef = React.useRef(new Float32Array(MAX_RIPPLES * 4));
    const rippleHead = React.useRef(0);
    const elapsedRef = React.useRef(0);
    const lastEmitRef = React.useRef(null);
    const ctaWavePulseRef = React.useRef(0); // time-of-last-CTA-wave; 0 = none recent
    const ctaHoverRef = React.useRef(0);
    const projRef = React.useRef(mat4Identity());
    const viewRef = React.useRef(mat4Identity());
    // Pre-load Google fonts used by both the canvas text texture AND the
    // CTA copy. loadGoogleFont is a no-op when called repeatedly.
    React.useEffect(() => {
        if (headingFontFamily && headingFontFamily !== 'Inherit') {
            loadGoogleFont(headingFontFamily, { weights: ['400', '500', '700', '800', '900'] });
        }
    }, [headingFontFamily]);
    /* ── GL init ─────────────────────────────────────────────────────── */
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', { antialias: true, alpha: false });
        if (!gl) {
            console.error('[water-ripple-headline] no webgl2');
            return;
        }
        glRef.current = gl;
        try {
            const planeProg = linkProgram(gl, VERT, FRAG);
            planeProgRef.current = planeProg;
            const skyProg = linkProgram(gl, SKY_VERT, SKY_FRAG);
            skyProgRef.current = skyProg;
            // Plane geometry — one VAO with positions, UVs, indices.
            const { positions, uvs, indices } = buildPlane(PLANE_SEGMENTS_X, PLANE_SEGMENTS_Y);
            planeIndexCountRef.current = indices.length;
            const planeVAO = gl.createVertexArray();
            planeVAORef.current = planeVAO;
            gl.bindVertexArray(planeVAO);
            const posBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
            gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
            const aPos = gl.getAttribLocation(planeProg, 'a_position');
            gl.enableVertexAttribArray(aPos);
            gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
            const uvBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
            gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
            const aUv = gl.getAttribLocation(planeProg, 'a_uv');
            gl.enableVertexAttribArray(aUv);
            gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);
            const idxBuf = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
            // Sky uses a separate full-screen triangle VAO (no indices).
            const skyVAO = gl.createVertexArray();
            skyVAORef.current = skyVAO;
            gl.bindVertexArray(skyVAO);
            const skyBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, skyBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const aSky = gl.getAttribLocation(skyProg, 'a_position');
            gl.enableVertexAttribArray(aSky);
            gl.vertexAttribPointer(aSky, 2, gl.FLOAT, false, 0, 0);
            gl.bindVertexArray(null);
            // Cache uniform locations.
            for (const name of [
                'u_proj', 'u_view', 'u_time', 'u_speed', 'u_amp', 'u_aspect',
                'u_rippleStrength', 'u_rippleDecay',
                'u_text', 'u_surfaceColor', 'u_waterTint', 'u_moonlight',
                'u_textColor', 'u_textOpacity', 'u_textScale',
                'u_specularIntensity', 'u_camPos', 'u_detail',
                'u_surfaceY', 'u_surfaceZ',
            ]) {
                uPlane.current[name] = gl.getUniformLocation(planeProg, name);
            }
            uPlane.current['u_ripples[0]'] = gl.getUniformLocation(planeProg, 'u_ripples[0]');
            for (const name of [
                'u_skyTop', 'u_skyBottom', 'u_moonlight', 'u_horizonY',
                'u_aspect', 'u_time', 'u_starDensity', 'u_starBrightness',
                'u_waterMaskY',
            ]) {
                uSky.current[name] = gl.getUniformLocation(skyProg, name);
            }
            // Set sampler to unit 0 ONCE (per the JS anti-pattern note).
            gl.useProgram(planeProg);
            gl.uniform1i(uPlane.current.u_text, 0);
            // Text texture — alpha channel carries glyph coverage.
            // FLIP_Y is FALSE: the canvas top row uploads as texUV.y=0. Combined
            // with the plane's UV (uvs.y = 1-v, so the back edge plane.y=+0.5
            // maps to texUV.y=0 = canvas top), the heading prints upright at the
            // back of the pool and reads right-way-up & left-to-right under the
            // +Z camera. See the orientation derivation in the coordinate notes.
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, TEXT_TEX_W, TEXT_TEX_H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            textTexRef.current = tex;
            // Off-DOM canvas used to render the headline copy.
            const tc = document.createElement('canvas');
            textCanvasRef.current = tc;
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.clearColor(0, 0, 0, 1);
        }
        catch (e) {
            console.error('[water-ripple-headline] init error:', e);
        }
        // We intentionally rebuild only on mount — slider changes flow
        // through uniforms, not through a recompile.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    /* ── Text texture: repaint when copy or font changes ──────────────── */
    React.useEffect(() => {
        const gl = glRef.current;
        const tex = textTexRef.current;
        const tc = textCanvasRef.current;
        if (!gl || !tex || !tc)
            return;
        paintTextCanvas(tc, {
            heading: headingText,
            fontFamily: headingFontFamily,
            fontWeight: headingFontWeight,
            color: textColor,
        });
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc);
    }, [headingText, headingFontFamily, headingFontWeight, textColor]);
    // When a webfont arrives after first paint, the next animation frame
    // will trigger a re-upload via this effect. We wait one tick.
    React.useEffect(() => {
        if (typeof document === 'undefined' || !('fonts' in document))
            return;
        let cancelled = false;
        document.fonts.ready.then(() => {
            if (cancelled)
                return;
            const gl = glRef.current;
            const tex = textTexRef.current;
            const tc = textCanvasRef.current;
            if (!gl || !tex || !tc)
                return;
            paintTextCanvas(tc, {
                heading: headingText,
                fontFamily: headingFontFamily,
                fontWeight: headingFontWeight,
                color: textColor,
            });
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc);
        }).catch(() => { });
        return () => { cancelled = true; };
    }, [headingText, headingFontFamily, headingFontWeight, textColor]);
    /* ── Resize ───────────────────────────────────────────────────────── */
    React.useEffect(() => {
        const gl = glRef.current;
        const canvas = canvasRef.current;
        if (!gl || !canvas)
            return;
        const dpr = Math.min(size.dpr || 1, 1.75);
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    /* ── Pointer events: click/tap emits a stronger ripple. CTA hover
         fires an expanding wavefront and re-emits on subsequent hovers. */
    React.useEffect(() => {
        const el = rootRef.current;
        if (!el)
            return;
        const onDown = (e) => {
            if (reducedMotion)
                return;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0)
                return;
            const ux = (e.clientX - rect.left) / rect.width;
            const uy = (e.clientY - rect.top) / rect.height;
            const pp = screenToPlane(ux, uy);
            if (!pp)
                return;
            emitRipple(pp.x, pp.y, 2.2);
        };
        el.addEventListener('pointerdown', onDown);
        return () => el.removeEventListener('pointerdown', onDown);
    }, [rootRef, reducedMotion]);
    React.useEffect(() => {
        const btn = ctaRef.current;
        if (!btn)
            return;
        const onEnter = () => {
            if (reducedMotion)
                return;
            ctaHoverRef.current = 1;
            emitCtaWave();
        };
        const onLeave = () => { ctaHoverRef.current = 0; };
        btn.addEventListener('pointerenter', onEnter);
        btn.addEventListener('pointerleave', onLeave);
        return () => {
            btn.removeEventListener('pointerenter', onEnter);
            btn.removeEventListener('pointerleave', onLeave);
        };
    }, [reducedMotion, showCta]);
    function emitRipple(planeX, planeY, intensity) {
        const idx = rippleHead.current % MAX_RIPPLES;
        const off = idx * 4;
        const arr = ripplesRef.current;
        arr[off + 0] = planeX;
        arr[off + 1] = planeY;
        arr[off + 2] = elapsedRef.current;
        arr[off + 3] = intensity;
        rippleHead.current++;
    }
    // Click handler — function vs string vs no-op per the skill's
    // "button → URL or callback" pattern. ALSO emits a CTA wave so the
    // click feedback is visible even on first hover (touch users skip
    // pointerenter).
    const handleCtaClick = (e) => {
        if (!reducedMotion)
            emitCtaWave();
        if (typeof onCTAClick === 'function') {
            e.preventDefault();
            onCTAClick(e);
            return;
        }
        if (typeof onCTAClick === 'string' && onCTAClick.length > 0) {
            e.preventDefault();
            window.location.href = onCTAClick;
        }
    };
    // CTA wave — a single high-intensity ripple at the CTA's world
    // position. We measure the button's DOM rect against the canvas's
    // rect to find the plane coords; throttled so frantic mouse jiggling
    // doesn't flood the ring buffer.
    function emitCtaWave() {
        const btn = ctaRef.current;
        const canvas = canvasRef.current;
        if (!btn || !canvas)
            return;
        const now = elapsedRef.current;
        if (now - ctaWavePulseRef.current < 0.6)
            return;
        ctaWavePulseRef.current = now;
        const cr = canvas.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        const ux = (br.left + br.width * 0.5 - cr.left) / cr.width;
        const uy = (br.top + br.height * 0.5 - cr.top) / cr.height;
        const pp = screenToPlane(ux, uy);
        if (!pp)
            return;
        emitRipple(pp.x, pp.y, 3.0);
    }
    // Camera parameters — kept in refs so screenToPlane can read the
    // same values the render loop uses.
    const camPosRef = React.useRef([0, 0.42, 1.6]);
    const camTargetRef = React.useRef([0, 0, -0.05]);
    const fovYRef = React.useRef((32 * Math.PI) / 180);
    const aspectRef = React.useRef(1);
    // Surface placement refs — the pointerdown effect re-binds rarely (deps
    // [rootRef, reducedMotion]), so its captured `screenToPlane` closure
    // would otherwise see STALE surfaceY/surfaceZ from the first render.
    // The move-emission path reads these from the current render scope; we
    // mirror them into refs so the click path uses the same live values.
    const surfaceYRef = React.useRef(surfaceY);
    const surfaceZRef = React.useRef(surfaceZ);
    React.useEffect(() => { surfaceYRef.current = surfaceY; }, [surfaceY]);
    React.useEffect(() => { surfaceZRef.current = surfaceZ; }, [surfaceZ]);
    // Proper unprojected raycast: shoot a ray from the camera through the
    // pixel and intersect it with the water plane (y = surfaceY in world
    // space). Then map the world XZ hit back to plane-XY.
    //
    // Returns null if:
    //   * the pixel ray points above the horizon (i.e. into the sky)
    //   * the hit lies outside the water plane bounds
    //     (plane-X in [-0.5..0.5]*aspect after the vertex stretch, plane-Y
    //     in [-0.5..0.5])
    function screenToPlane(ux, uy) {
        const canvas = canvasRef.current;
        if (!canvas)
            return null;
        const aspect = aspectRef.current;
        const fovY = fovYRef.current;
        // Build camera basis (right-handed, +Y up).
        const cam = camPosRef.current;
        const tgt = camTargetRef.current;
        let fx = tgt[0] - cam[0], fy = tgt[1] - cam[1], fz = tgt[2] - cam[2];
        const fl = Math.hypot(fx, fy, fz) || 1;
        fx /= fl;
        fy /= fl;
        fz /= fl;
        // right = forward × up
        let rx = fy * 0 - fz * 1;
        let ry = fz * 0 - fx * 0;
        let rz = fx * 1 - fy * 0;
        // Using up = (0,1,0): right = (forward.y*0 - forward.z*1, forward.z*0 - forward.x*0, forward.x*1 - forward.y*0)
        rx = -fz;
        ry = 0;
        rz = fx;
        const rl = Math.hypot(rx, ry, rz) || 1;
        rx /= rl;
        ry /= rl;
        rz /= rl;
        // up = right × forward
        const ux2 = ry * fz - rz * fy;
        const uy2 = rz * fx - rx * fz;
        const uz2 = rx * fy - ry * fx;
        // NDC for this pixel: x in [-1..1], y in [-1..1] (top→bottom flipped).
        const nx = ux * 2 - 1;
        const ny = 1 - uy * 2;
        const tan = Math.tan(fovY * 0.5);
        // Direction in world space.
        const sx = nx * tan * aspect;
        const sy = ny * tan;
        let dx = fx + rx * sx + ux2 * sy;
        let dy = fy + ry * sx + uy2 * sy;
        let dz = fz + rz * sx + uz2 * sy;
        const dl = Math.hypot(dx, dy, dz) || 1;
        dx /= dl;
        dy /= dl;
        dz /= dl;
        // Intersect with the water plane y = surfaceY. Read from refs so
        // stale-closure callers (e.g. the pointerdown handler bound in a
        // useEffect with limited deps) still see the live slider values.
        const sY = surfaceYRef.current;
        const sZ = surfaceZRef.current;
        // cam.y + t*dy = sY → t = (sY - cam.y) / dy
        if (dy >= -1e-4)
            return null; // ray points up or parallel — sky
        const t = (sY - cam[1]) / dy;
        if (t <= 0)
            return null;
        const wx = cam[0] + t * dx;
        const wz = cam[2] + t * dz;
        // World → plane: worldX = planeX * aspect, worldZ = -planeY + sZ.
        const planeX = wx / Math.max(aspect, 1e-4);
        const planeY = -(wz - sZ);
        if (planeX < -0.5 || planeX > 0.5)
            return null;
        if (planeY < -0.5 || planeY > 0.5)
            return null;
        return { x: planeX, y: planeY };
    }
    const effSpeed = reducedMotion ? 0 : waveSpeed;
    useHeroAnimationFrame(rootRef, ({ elapsed, delta }) => {
        elapsedRef.current = elapsed;
        const gl = glRef.current;
        const planeProg = planeProgRef.current;
        const skyProg = skyProgRef.current;
        const canvas = canvasRef.current;
        if (!gl || !planeProg || !skyProg || !canvas)
            return;
        // Pointer-travel wake emission — distance-based to keep spacing
        // uniform regardless of speed (the catalog-mandated form). The
        // pointer is unprojected onto the water plane via screenToPlane;
        // if the cursor is over the sky (above the water silhouette) or
        // past the plane bounds, pp is null and we skip emission so the
        // sky region never spawns ripples.
        if (input.active && !reducedMotion) {
            const pp = screenToPlane(input.x, input.y);
            if (pp) {
                const last = lastEmitRef.current;
                if (!last) {
                    emitRipple(pp.x, pp.y, 1.0);
                    lastEmitRef.current = { x: pp.x, y: pp.y };
                }
                else {
                    const dx = pp.x - last.x;
                    const dy = pp.y - last.y;
                    const dist = Math.sqrt(dx * dx + dy * dy);
                    if (dist >= EMISSION_SPACING) {
                        const steps = Math.min(8, Math.floor(dist / EMISSION_SPACING));
                        for (let i = 1; i <= steps; i++) {
                            const u = (i * EMISSION_SPACING) / dist;
                            emitRipple(last.x + dx * u, last.y + dy * u, 1.0);
                        }
                        lastEmitRef.current = {
                            x: last.x + dx * ((steps * EMISSION_SPACING) / dist),
                            y: last.y + dy * ((steps * EMISSION_SPACING) / dist),
                        };
                    }
                }
            }
            else {
                // Cursor flew off the water (into the sky region). Drop
                // the trail so the next return doesn't draw a long jump.
                lastEmitRef.current = null;
            }
        }
        else {
            lastEmitRef.current = null;
        }
        const aspect = canvas.width / Math.max(1, canvas.height);
        // Standard right-handed camera: positive Z, looking toward -Z so
        // screen-right maps to world +X (NO mirror). The camera orbits the
        // water-surface centre at a fixed distance; cameraTilt (degrees)
        // chooses the pitch above the plane: 0° = nearly grazing the
        // horizon, 90° = top-down. The user can dial it through the
        // customizer.
        const tiltDeg = Math.max(0, Math.min(60, cameraTilt));
        // Lift base so the pivot sits roughly mid-pool when surfaceY changes.
        const tiltRad = (tiltDeg * Math.PI) / 180 + 0.10; // small floor so tilt=0 is "very low" not zero
        const camDist = 1.65;
        // IMPORTANT: the camera is anchored at a FIXED world pivot (origin).
        // The surfaceY/Z sliders translate the water mesh inside the vertex
        // shader (u_surfaceY/Z). If we also moved the camera by the same
        // amount the slider would be a silent no-op (plane and camera shift
        // together → no parallax). Keeping the camera anchored makes the
        // translation actually visible to the viewer.
        const camPos = [
            0,
            Math.sin(tiltRad) * camDist,
            Math.cos(tiltRad) * camDist,
        ];
        // Look at the world origin — the rest pose of the water plane.
        const camTarget = [0, 0, 0];
        const fovY = (32 * Math.PI) / 180;
        perspective(projRef.current, fovY, aspect, 0.05, 30);
        lookAt(viewRef.current, camPos, camTarget, [0, 1, 0]);
        // Stash for screenToPlane.
        camPosRef.current = camPos;
        camTargetRef.current = camTarget;
        fovYRef.current = fovY;
        aspectRef.current = aspect;
        const [skTopR, skTopG, skTopB] = parseHex(skyTop);
        const [skBotR, skBotG, skBotB] = parseHex(skyBottom);
        const [moonR, moonG, moonB] = parseHex(moonlightColor);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        // ── Compute screen-space waterline for star masking ─────────
        // Project the far edge of the water plane (world ≈ surfaceZ - 0.5)
        // onto NDC and convert to v_uv.y in [0..1]. Stars are masked OFF
        // below this line so they never appear inside the water region.
        // We use the back edge (farthest from camera) — that's the visible
        // silhouette horizon. Build a 4-vector and run it through proj*view.
        function projectY(wx, wy, wz) {
            const v = viewRef.current;
            const p = projRef.current;
            const vx = v[0] * wx + v[4] * wy + v[8] * wz + v[12];
            const vy = v[1] * wx + v[5] * wy + v[9] * wz + v[13];
            const vz = v[2] * wx + v[6] * wy + v[10] * wz + v[14];
            const vw = v[3] * wx + v[7] * wy + v[11] * wz + v[15];
            const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw;
            const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw;
            if (Math.abs(cw) < 1e-6)
                return 0.5;
            return cy / cw * 0.5 + 0.5;
        }
        // Use the centre of the back edge as the horizon line.
        const waterMaskY = projectY(0, surfaceY, surfaceZ - 0.5);
        // ── Sky pass ─────────────────────────────────────────────────
        gl.disable(gl.DEPTH_TEST);
        gl.useProgram(skyProg);
        gl.bindVertexArray(skyVAORef.current);
        gl.uniform3f(uSky.current.u_skyTop, skTopR, skTopG, skTopB);
        gl.uniform3f(uSky.current.u_skyBottom, skBotR, skBotG, skBotB);
        gl.uniform3f(uSky.current.u_moonlight, moonR, moonG, moonB);
        gl.uniform1f(uSky.current.u_horizonY, horizonY);
        gl.uniform1f(uSky.current.u_aspect, aspect);
        gl.uniform1f(uSky.current.u_time, reducedMotion ? 0 : elapsed);
        gl.uniform1f(uSky.current.u_starDensity, Math.max(0, Math.min(1, starDensity)));
        gl.uniform1f(uSky.current.u_starBrightness, Math.max(0, starBrightness));
        gl.uniform1f(uSky.current.u_waterMaskY, Math.max(0, Math.min(1, waterMaskY)));
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        // ── Plane pass ───────────────────────────────────────────────
        gl.enable(gl.DEPTH_TEST);
        gl.useProgram(planeProg);
        gl.bindVertexArray(planeVAORef.current);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, textTexRef.current);
        const [srfR, srfG, srfB] = parseHex(surfaceColor);
        const [tntR, tntG, tntB] = parseHex(waterTint);
        const [txR, txG, txB] = parseHex(textColor);
        // Under reduced motion we freeze the clock so the analytic chop,
        // glitter column and grain all hold still — a calm mirror.
        const effTime = reducedMotion ? 0 : elapsed;
        gl.uniformMatrix4fv(uPlane.current.u_proj, false, projRef.current);
        gl.uniformMatrix4fv(uPlane.current.u_view, false, viewRef.current);
        gl.uniform1f(uPlane.current.u_time, effTime);
        gl.uniform1f(uPlane.current.u_speed, effSpeed);
        gl.uniform1f(uPlane.current.u_amp, waveAmplitude);
        gl.uniform1f(uPlane.current.u_aspect, aspect);
        gl.uniform1f(uPlane.current.u_rippleStrength, rippleStrength);
        gl.uniform1f(uPlane.current.u_rippleDecay, rippleDecay);
        gl.uniform3f(uPlane.current.u_surfaceColor, srfR, srfG, srfB);
        gl.uniform3f(uPlane.current.u_waterTint, tntR, tntG, tntB);
        gl.uniform3f(uPlane.current.u_moonlight, moonR, moonG, moonB);
        gl.uniform3f(uPlane.current.u_textColor, txR, txG, txB);
        gl.uniform1f(uPlane.current.u_textOpacity, textOpacity);
        gl.uniform1f(uPlane.current.u_textScale, textScale);
        gl.uniform1f(uPlane.current.u_specularIntensity, specularIntensity);
        gl.uniform1f(uPlane.current.u_detail, surfaceDetail);
        gl.uniform1f(uPlane.current.u_surfaceY, surfaceY);
        gl.uniform1f(uPlane.current.u_surfaceZ, surfaceZ);
        gl.uniform3f(uPlane.current.u_camPos, camPos[0], camPos[1], camPos[2]);
        gl.uniform4fv(uPlane.current['u_ripples[0]'], ripplesRef.current);
        gl.drawElements(gl.TRIANGLES, planeIndexCountRef.current, gl.UNSIGNED_INT, 0);
        // silence unused
        void delta;
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { children: _jsx("canvas", { ref: canvasRef, className: "crazygl-wrh-canvas", "aria-hidden": "true" }) }), _jsxs("crazygl-content", { children: [_jsx("h1", { className: "crazygl-wrh-sr-heading", children: headingText }), subheadingText ? (_jsx("crazygl-subheading", { children: subheadingText })) : null] }), showCta ? (_jsx("crazygl-overlay", { children: _jsx("div", { className: "crazygl-wrh-cta-anchor", children: _jsx("button", { ref: ctaRef, type: "button", onClick: handleCtaClick, className: "crazygl-wrh-cta", children: ctaText }) }) })) : null] }));
}
export default function WaterRippleHeadline(props) {
    return _jsx(CrazyGLWrapper, { hero: WaterRippleHeadlineHero, metadata: metadata, ...props });
}
export { metadata };
