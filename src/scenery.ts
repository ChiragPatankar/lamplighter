/**
 * What surrounds the 3D night city: the size of the endless ground, the plaza's soft edge and the distant skyline.
 * Pure (no Node, no DOM, no three.js), so the page and the tests use the same numbers.
 *
 * Same units and axes as the city's layout: metres, more or less, y up, the city around the origin.
 */
import type { Vec3 } from './city-layout.ts';
import { seeded } from './random.ts';

/** The sky dome's radius: everything else stands inside it. */
export const SKY_RADIUS = 2400;
/** The ground disc's radius: far beyond any camera position, so its rim is lost in the fog. */
export const GROUND_RADIUS = 2300;
/** How far the plaza's lighter paving takes to fade into the ground, beyond its core. */
export const PLAZA_FEATHER = 22;

/** The skyline's towers sink this far into the ground, so no seam shows where they meet it. */
const SKYLINE_FOOTING = 2;
const SKYLINE_SLOTS = 220;
const SKYLINE_FLOOR = 4.5;

/** One box of a distant tower, rotated `angle` about its own vertical axis, standing on `base`. */
export interface SkylineBox {
  x: number;
  z: number;
  angle: number;
  width: number;
  depth: number;
  base: number;
  height: number;
}

export interface SkylineTower {
  /** How far the tower stands from the city's centre. */
  distance: number;
  /** The body first, then an optional narrower crown and an optional mast. */
  boxes: SkylineBox[];
  /** A few dim windows on the face that looks at the city, or none. */
  windows: Vec3[];
  /** The red aircraft light on the very top, on some of the tall ones. */
  beacon: Vec3 | null;
}

export interface Skyline {
  near: number;
  far: number;
  towers: SkylineTower[];
}

/**
 * How lit the plaza is at a point, measured from its centre: 0 inside its core, rising smoothly to 1 at `feather`
 * beyond it, with rounded corners, so the paving melts into the ground without a straight edge.
 */
export function plazaFade(x: number, z: number, halfWidth: number, halfDepth: number, feather = PLAZA_FEATHER): number {
  const outside = Math.hypot(Math.max(0, Math.abs(x) - halfWidth), Math.max(0, Math.abs(z) - halfDepth));
  const t = Math.min(1, outside / Math.max(feather, Number.EPSILON));
  return t * t * (3 - 2 * t);
}

/** Where the skyline stands: well beyond the farthest camera, well inside the ground's rim. */
export function skylineRing(farthest: number): { near: number; far: number } {
  const near = Math.min(GROUND_RADIUS * 0.6, Math.max(1100, farthest * 2));
  return { near, far: near + 450 };
}

/** A point on a tower's face towards the city: `across` along the face, `up` above the ground. */
function onFace(body: SkylineBox, across: number, up: number): Vec3 {
  const inward = -(body.depth / 2 + 0.8);
  const cos = Math.cos(body.angle);
  const sin = Math.sin(body.angle);
  return { x: body.x + cos * across + sin * inward, y: up, z: body.z - sin * across + cos * inward };
}

function towerWindows(random: () => number, body: SkylineBox): Vec3[] {
  if (random() > 0.4) {
    return [];
  }
  const floors = Math.max(1, Math.floor((body.base + body.height) / SKYLINE_FLOOR) - 1);
  const count = 2 + Math.floor(random() * 8);
  return Array.from({ length: count }, () => onFace(body, (random() - 0.5) * body.width * 0.8, (1 + Math.floor(random() * floors)) * SKYLINE_FLOOR));
}

/** The crown and mast above a body, if it has them; the last box is the top. */
function upperBoxes(random: () => number, body: SkylineBox, tall: boolean): SkylineBox[] {
  const boxes: SkylineBox[] = [];
  let top = body.base + body.height;
  if (random() < 0.3) {
    const narrow = 0.55 + random() * 0.2;
    const crown = { ...body, width: body.width * narrow, depth: body.depth * narrow, base: top, height: body.height * (0.12 + random() * 0.18) };
    boxes.push(crown);
    top += crown.height;
  }
  if (tall && random() < 0.5) {
    boxes.push({ ...body, width: 2.5, depth: 2.5, base: top, height: 8 + random() * 12 });
  }
  return boxes;
}

function tower(random: () => number, angle: number, distance: number, crowd: number, scale: number): SkylineTower {
  const width = (12 + random() * 30) * scale;
  const height = (22 + random() * 45 + crowd * random() * 80) * scale;
  const x = Math.sin(angle) * distance;
  const z = Math.cos(angle) * distance;
  const body: SkylineBox = { x, z, angle, width, depth: width * (0.6 + random() * 0.4), base: -SKYLINE_FOOTING, height: height + SKYLINE_FOOTING };
  const tall = height > 95 * scale;
  const boxes = [body, ...upperBoxes(random, body, tall)];
  const windows = towerWindows(random, body);
  const top = boxes.at(-1) ?? body;
  const beacon = tall || random() < 0.06 ? { x, y: top.base + top.height + 0.8, z } : null;
  return { distance, boxes, windows, beacon };
}

/**
 * The distant skyline: towers all around the horizon in clusters and gaps, in several depths, varied in width and
 * height, a few with dim windows or an aircraft light. The same every time.
 */
export function layoutSkyline(farthest: number): Skyline {
  const { near, far } = skylineRing(farthest);
  const random = seeded(7_919);
  const towers: SkylineTower[] = [];
  for (let slot = 0; slot < SKYLINE_SLOTS; slot += 1) {
    const angle = (slot / SKYLINE_SLOTS) * Math.PI * 2 + (random() - 0.5) * 0.02;
    const crowd = 0.5 + 0.5 * Math.sin(angle * 3 + 0.7) * Math.cos(angle * 7 - 0.3);
    const keep = random() < 0.3 + 0.7 * crowd;
    const distance = near + random() * (far - near);
    if (keep) {
      towers.push(tower(random, angle, distance, crowd, distance / near));
    }
  }
  return { near, far, towers };
}
