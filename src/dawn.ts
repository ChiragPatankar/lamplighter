/**
 * The sky of the 3D city through the night: the page's own night palette at the start, deep night for most of it,
 * the blue hour, then first light with a warm glow on the horizon. Pure numbers (sRGB, 0 to 1), so it can be tested
 * without WebGL and the page can set them on its uniforms and colours without making anything new.
 */

export type Rgb = [number, number, number];

export interface Sky {
  top: Rgb;
  middle: Rgb;
  /** The sky at the horizon, which is also the fog's colour, so the ground melts into it. */
  horizon: Rgb;
  ground: Rgb;
  /** The sunrise glow low in the sky, and how strong it is (0 to 1). */
  glow: Rgb;
  glowStrength: number;
  hemisphereSky: Rgb;
  hemisphereGround: Rgb;
  hemisphereIntensity: number;
  /** How visible the stars are (0 to 1), and the moon's brightness. */
  stars: number;
  moon: number;
}

interface Keyframe {
  share: number;
  top: number;
  middle: number;
  horizon: number;
  ground: number;
  glow: number;
  glowStrength: number;
  hemisphereSky: number;
  hemisphereGround: number;
  hemisphereIntensity: number;
  stars: number;
  moon: number;
}

/** The first frame is the page's night palette, exactly as it is outside the replay. */
const NIGHT: Keyframe = {
  share: 0,
  top: 0x03050e,
  middle: 0x0a1130,
  horizon: 0x1b2249,
  ground: 0x080c1d,
  glow: 0x000000,
  glowStrength: 0,
  hemisphereSky: 0x5b6cc0,
  hemisphereGround: 0x0b0e1f,
  hemisphereIntensity: 2.4,
  stars: 1,
  moon: 1,
};

const KEYFRAMES: readonly Keyframe[] = [
  NIGHT,
  { ...NIGHT, share: 0.55, top: 0x04060f, middle: 0x0c1334, horizon: 0x1f2551, stars: 1 },
  {
    share: 0.8,
    top: 0x0b1230,
    middle: 0x222a5e,
    horizon: 0x4b4374,
    ground: 0x0c1023,
    glow: 0xd9774a,
    glowStrength: 0.35,
    hemisphereSky: 0x6c79c8,
    hemisphereGround: 0x14121f,
    hemisphereIntensity: 2.6,
    stars: 0.55,
    moon: 0.85,
  },
  {
    share: 1,
    top: 0x1a2756,
    middle: 0x4b5289,
    horizon: 0xb98479,
    ground: 0x15172b,
    glow: 0xffa964,
    glowStrength: 1,
    hemisphereSky: 0x8f9bd8,
    hemisphereGround: 0x2a2030,
    hemisphereIntensity: 2.9,
    stars: 0.12,
    moon: 0.6,
  },
];

/** The keyframes as sRGB triples, read once. */
const FRAMES = KEYFRAMES.map((frame) => ({
  ...frame,
  colours: {
    top: rgb(frame.top),
    middle: rgb(frame.middle),
    horizon: rgb(frame.horizon),
    ground: rgb(frame.ground),
    glow: rgb(frame.glow),
    hemisphereSky: rgb(frame.hemisphereSky),
    hemisphereGround: rgb(frame.hemisphereGround),
  },
}));

const COLOUR_KEYS = ['top', 'middle', 'horizon', 'ground', 'glow', 'hemisphereSky', 'hemisphereGround'] as const;

/** A hex colour, e.g. 0x1b2249, as sRGB from 0 to 1. */
export function rgb(hex: number): Rgb {
  return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
}

/** A sky to fill in with skyAt. */
export function newSky(): Sky {
  return {
    top: [0, 0, 0],
    middle: [0, 0, 0],
    horizon: [0, 0, 0],
    ground: [0, 0, 0],
    glow: [0, 0, 0],
    glowStrength: 0,
    hemisphereSky: [0, 0, 0],
    hemisphereGround: [0, 0, 0],
    hemisphereIntensity: 0,
    stars: 0,
    moon: 0,
  };
}

function mix(a: number, b: number, amount: number): number {
  return amount >= 1 ? b : a + (b - a) * amount;
}

/**
 * The sky `share` of the way through the night (0 to 1), written into `out` so a page can call it every frame without
 * making anything new.
 */
export function skyAt(share: number, out: Sky = newSky()): Sky {
  const at = Math.min(1, Math.max(0, Number.isFinite(share) ? share : 0));
  let next = 1;
  while (next < FRAMES.length - 1 && FRAMES[next].share < at) {
    next += 1;
  }
  const from = FRAMES[next - 1];
  const to = FRAMES[next];
  const linear = (at - from.share) / (to.share - from.share);
  // Eased between keyframes, so the sky never changes pace with a jolt.
  const amount = linear * linear * (3 - 2 * linear);
  for (const key of COLOUR_KEYS) {
    const target = out[key];
    for (let channel = 0; channel < 3; channel += 1) {
      target[channel] = mix(from.colours[key][channel], to.colours[key][channel], amount);
    }
  }
  out.glowStrength = mix(from.glowStrength, to.glowStrength, amount);
  out.hemisphereIntensity = mix(from.hemisphereIntensity, to.hemisphereIntensity, amount);
  out.stars = mix(from.stars, to.stars, amount);
  out.moon = mix(from.moon, to.moon, amount);
  return out;
}
