import {
  AdditiveBlending,
  BackSide,
  BoxGeometry,
  BufferGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  FogExp2,
  HemisphereLight,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  Object3D,
  PlaneGeometry,
  Points,
  PointsMaterial,
  Quaternion,
  type Scene,
  ShaderMaterial,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Vector3,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CityPlan, CityStreet, Vec3 } from '../city-layout.ts';
import { newSky, type Rgb, skyAt } from '../dawn.ts';
import { seeded } from '../random.ts';
import { GROUND_RADIUS, layoutSkyline, PLAZA_FEATHER, plazaFade, SKY_RADIUS, type Skyline } from '../scenery.ts';
import { districtTexture, glowTexture, moonTexture } from './textures.ts';

/** Where the moon hangs: low, behind the city and a little to the left, as seen from the opening view. */
export const MOON_DIRECTION = new Vector3(-0.34, 0.2, -0.92).normalize();
/** Where the first light comes up at the end of a replay: low, behind the city and to the right. */
const DAWN_DIRECTION = new Vector3(0.55, 0.03, -0.83).normalize();
/** The sky at the horizon and the fog are one colour, so the ground fades into the sky without a seam. */
const HORIZON = 0x1b2249;
const GROUND = 0x080c1d;
const PLAZA = 0x0e1430;
const MOON_GLOW = 0x4c5276;
const MOON_COLOUR = 0xb9b6aa;
const MOON_LIGHT = 1.6;
const LAMP_SPACING = 8.5;

const dummy = new Object3D();

function setInstance(mesh: InstancedMesh, index: number, position: Vector3, scale: Vector3, rotationY = 0): void {
  dummy.position.copy(position);
  dummy.rotation.set(0, rotationY, 0);
  dummy.scale.copy(scale);
  dummy.updateMatrix();
  mesh.setMatrixAt(index, dummy.matrix);
}

const SKY_VERTEX = `
varying vec3 vDirection;
void main() {
  vDirection = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SKY_FRAGMENT = `
uniform vec3 top;
uniform vec3 middle;
uniform vec3 horizon;
uniform vec3 moonGlow;
uniform vec3 moonDirection;
uniform vec3 dawnGlow;
uniform vec3 dawnDirection;
varying vec3 vDirection;
void main() {
  vec3 direction = normalize(vDirection);
  float height = max(direction.y, 0.0);
  vec3 colour = mix(horizon, middle, smoothstep(0.0, 0.22, height));
  colour = mix(colour, top, smoothstep(0.22, 0.85, height));
  float towardsMoon = max(dot(direction, moonDirection), 0.0);
  colour += moonGlow * (pow(towardsMoon, 18.0) * 0.5 + pow(towardsMoon, 4.0) * 0.06);
  float towardsDawn = max(dot(direction, dawnDirection), 0.0);
  float low = 1.0 - smoothstep(0.0, 0.3, height);
  colour += dawnGlow * low * (pow(towardsDawn, 6.0) * 0.85 + 0.25);
  gl_FragColor = vec4(colour, 1.0);
  #include <colorspace_fragment>
}`;

/** The night sky: deep blue overhead, lighter at the horizon, a little brighter around the moon. */
function sky(): Mesh<SphereGeometry, ShaderMaterial> {
  const material = new ShaderMaterial({
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_FRAGMENT,
    side: BackSide,
    depthWrite: false,
    uniforms: {
      top: { value: new Color(0x03050e) },
      middle: { value: new Color(0x0a1130) },
      horizon: { value: new Color(HORIZON) },
      moonGlow: { value: new Color(MOON_GLOW) },
      moonDirection: { value: MOON_DIRECTION },
      dawnGlow: { value: new Color(0, 0, 0) },
      dawnDirection: { value: DAWN_DIRECTION },
    },
  });
  const mesh = new Mesh(new SphereGeometry(SKY_RADIUS, 48, 24), material);
  mesh.renderOrder = -2;
  return mesh;
}

const STAR_VERTEX = `
uniform float time;
uniform float pixelRatio;
attribute float size;
attribute float phase;
varying float vAlpha;
void main() {
  float lift = smoothstep(0.02, 0.3, normalize(position).y);
  vAlpha = lift * (0.6 + 0.4 * sin(time * (0.5 + phase * 1.3) + phase * 40.0));
  gl_PointSize = size * pixelRatio;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const STAR_FRAGMENT = `
uniform float visibility;
varying float vAlpha;
void main() {
  float glow = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5));
  gl_FragColor = vec4(vec3(0.87, 0.9, 1.0) * glow * vAlpha * visibility, 1.0);
}`;

/** A geometry made of float attributes, each given as its values and how many values make one item. */
function geometryOf(attributes: Record<string, [values: number[], itemSize: number]>): BufferGeometry {
  const geometry = new BufferGeometry();
  for (const [name, [values, itemSize]] of Object.entries(attributes)) {
    geometry.setAttribute(name, new Float32BufferAttribute(values, itemSize));
  }
  return geometry;
}

/** Twinkling stars on the upper half of the sky. */
function stars(pixelRatio: number): { points: Points; material: ShaderMaterial } {
  const random = seeded(20_261_218);
  const count = 1400;
  const positions: number[] = [];
  const sizes: number[] = [];
  const phases: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const y = 0.03 + random() * 0.97;
    const angle = random() * Math.PI * 2;
    const ring = Math.sqrt(1 - y * y);
    positions.push(Math.cos(angle) * ring * 2000, y * 2000, Math.sin(angle) * ring * 2000);
    sizes.push(random() < 0.08 ? 2.6 + random() * 1.4 : 1 + random() * 1.4);
    phases.push(random());
  }
  const geometry = geometryOf({ position: [positions, 3], size: [sizes, 1], phase: [phases, 1] });
  const material = new ShaderMaterial({
    vertexShader: STAR_VERTEX,
    fragmentShader: STAR_FRAGMENT,
    uniforms: { time: { value: 0 }, pixelRatio: { value: pixelRatio }, visibility: { value: 1 } },
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
  });
  const points = new Points(geometry, material);
  points.renderOrder = -1;
  return { points, material };
}

function moon(): Sprite {
  const sprite = new Sprite(new SpriteMaterial({ map: moonTexture(), color: MOON_COLOUR, fog: false, depthWrite: false, transparent: true }));
  sprite.position.copy(MOON_DIRECTION).multiplyScalar(SKY_RADIUS * 0.8);
  sprite.scale.setScalar(460);
  sprite.renderOrder = -1;
  return sprite;
}

/**
 * A slightly lighter plaza under the city whose paving fades into the ground with rounded corners: its rim is the
 * ground's own colour, so no edge shows.
 */
function plaza(plan: CityPlan): Mesh<PlaneGeometry, MeshLambertMaterial> {
  const { minX, maxX, minZ, maxZ } = plan.bounds;
  const halfWidth = (maxX - minX) / 2 + 8;
  const halfDepth = (maxZ - minZ) / 2 + 12;
  const geometry = new PlaneGeometry(2 * (halfWidth + PLAZA_FEATHER), 2 * (halfDepth + PLAZA_FEATHER), 32, 48).rotateX(-Math.PI / 2);
  const position = geometry.getAttribute('position');
  const paving = new Color(PLAZA);
  const ground = new Color(GROUND);
  const colour = new Color();
  const colours: number[] = [];
  for (let index = 0; index < position.count; index += 1) {
    colour.lerpColors(paving, ground, plazaFade(position.getX(index), position.getZ(index), halfWidth, halfDepth));
    colours.push(colour.r, colour.g, colour.b);
  }
  geometry.setAttribute('color', new Float32BufferAttribute(colours, 3));
  const mesh = new Mesh(geometry, new MeshLambertMaterial({ vertexColors: true }));
  mesh.position.set((minX + maxX) / 2, 0.03, (minZ + maxZ) / 2 + 4);
  return mesh;
}

/**
 * An endless ground (a disc far beyond any camera, its rim lost in the fog, which is the sky's horizon colour), the
 * plaza, streets with dashed centre lines, and district names.
 */
function ground(scene: Scene, plan: CityPlan): { floor: MeshLambertMaterial; plaza: MeshLambertMaterial } {
  const floor = new Mesh(new CircleGeometry(GROUND_RADIUS, 96).rotateX(-Math.PI / 2), new MeshLambertMaterial({ color: GROUND }));
  const paving = plaza(plan);
  scene.add(floor, paving);

  const roads = new InstancedMesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new MeshLambertMaterial({ color: 0x171f40 }), plan.streets.length);
  const dashesPerStreet = plan.streets.map((street) => Math.max(0, Math.floor((street.x2 - street.x1) / 4)));
  const dashes = new InstancedMesh(
    new PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new MeshBasicMaterial({ color: 0x4d4636 }),
    dashesPerStreet.reduce((sum, count) => sum + count, 0),
  );
  let dash = 0;
  plan.streets.forEach((street, index) => {
    setInstance(roads, index, new Vector3((street.x1 + street.x2) / 2, 0.06, street.z), new Vector3(street.x2 - street.x1, 1, street.width));
    for (let step = 0; step < dashesPerStreet[index]; step += 1) {
      setInstance(dashes, dash, new Vector3(street.x1 + 2 + step * 4, 0.09, street.z), new Vector3(1.7, 1, 0.14));
      dash += 1;
    }
  });
  scene.add(roads, dashes);
  return { floor: floor.material, plaza: paving.material };
}

/** Each district's name painted on the street in front of it, reading from the opening view. */
function districtSigns(plan: CityPlan, names: readonly { name: string; path: string }[]): Mesh[] {
  return plan.signs.map((sign) => {
    const district = names[sign.district] ?? { name: '', path: '' };
    const { map, aspect } = districtTexture(district.name, district.path);
    const height = 3.6;
    const paint = new Mesh(
      new PlaneGeometry(height * aspect, height).rotateX(-Math.PI / 2),
      new MeshBasicMaterial({ map, transparent: true, opacity: 0.75, depthWrite: false }),
    );
    paint.position.set(sign.x - (height * aspect) / 2, 0.14, sign.z);
    return paint;
  });
}

function lampSpots(streets: readonly CityStreet[]): Vector3[] {
  const spots: Vector3[] = [];
  for (const street of streets) {
    const edge = street.width / 2 + 0.6;
    let side = 1;
    for (let x = street.x1 + 3; x <= street.x2 - 3; x += LAMP_SPACING) {
      spots.push(new Vector3(x, 0, street.z + side * edge));
      side = -side;
    }
  }
  return spots;
}

/** What a power cut turns off: each light's material and its brightness with the power on. */
interface Light {
  material: MeshBasicMaterial | PointsMaterial;
  colour: Color;
}

/** Street lamps along every street: a pole, a bright head, a soft glow and a pool of light on the ground. */
function streetLamps(scene: Scene, plan: CityPlan): Light[] {
  const spots = lampSpots(plan.streets);
  const poles = new InstancedMesh(new CylinderGeometry(0.05, 0.08, 1, 6).translate(0, 0.5, 0), new MeshLambertMaterial({ color: 0x2a3358 }), spots.length);
  const heads = new InstancedMesh(new SphereGeometry(0.17, 10, 8), new MeshBasicMaterial({ color: new Color(1, 0.86, 0.6) }), spots.length);
  const glow = glowTexture();
  const pools = new InstancedMesh(
    new PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    new MeshBasicMaterial({ map: glow, color: 0xffad5a, transparent: true, opacity: 0.3, blending: AdditiveBlending, depthWrite: false }),
    spots.length,
  );
  const halo: number[] = [];
  spots.forEach((spot, index) => {
    setInstance(poles, index, spot, new Vector3(1, 3.2, 1));
    setInstance(heads, index, new Vector3(spot.x, 3.25, spot.z), new Vector3(1, 1, 1));
    setInstance(pools, index, new Vector3(spot.x, 0.12, spot.z), new Vector3(9, 1, 9));
    halo.push(spot.x, 3.25, spot.z);
  });
  const halos = new Points(
    geometryOf({ position: [halo, 3] }),
    new PointsMaterial({ map: glow, color: 0xffbf6b, size: 5, transparent: true, opacity: 0.7, blending: AdditiveBlending, depthWrite: false }),
  );
  scene.add(poles, heads, pools, halos);
  return [heads.material, pools.material, halos.material].map((material) => ({ material, colour: material.color.clone() }));
}

/** Shared by the skyline's towers and lights: how much of the horizon's haze lies between the camera and a point. */
const HAZE = `
uniform float hazeNear;
uniform float hazeFar;
float hazeAt(vec3 world) {
  return mix(0.2, 0.55, smoothstep(hazeNear, hazeFar, distance(world, cameraPosition)));
}`;

const TOWER_VERTEX = `
${HAZE}
varying float vHaze;
varying float vHeight;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vHaze = hazeAt(world.xyz);
  vHeight = world.y;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

/** Flat, dark and crisp, lighter with distance, and melting into the haze near the ground. */
const TOWER_FRAGMENT = `
uniform vec3 silhouette;
uniform vec3 horizon;
varying float vHaze;
varying float vHeight;
void main() {
  float mist = 1.0 - smoothstep(0.0, 14.0, vHeight);
  gl_FragColor = vec4(mix(silhouette, horizon, clamp(vHaze + mist * 0.45, 0.0, 1.0)), 1.0);
  #include <colorspace_fragment>
}`;

const LIGHT_VERTEX = `
${HAZE}
uniform vec3 horizon;
uniform float time;
uniform float pixelRatio;
uniform float power;
attribute vec3 tint;
attribute float size;
attribute float blink;
varying vec3 vColour;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  // sign(time) keeps every light steady while time stands still (reduced motion), and out of step otherwise.
  float pulse = 1.0 - blink * 0.65 * (0.5 - 0.5 * cos(time * 2.0 + position.x * sign(time)));
  vColour = mix(tint * pulse * power, horizon, hazeAt(world.xyz));
  gl_PointSize = size * pixelRatio;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

const LIGHT_FRAGMENT = `
varying vec3 vColour;
void main() {
  gl_FragColor = vec4(vColour, 1.0);
  #include <colorspace_fragment>
}`;

/** All the skyline's boxes as one geometry: one draw for the whole horizon. */
function towerGeometry(layout: Skyline): BufferGeometry {
  const unit = new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const matrix = new Matrix4();
  const turn = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const boxes = layout.towers.flatMap((tower) => tower.boxes);
  const parts = boxes.map((box) =>
    unit.clone().applyMatrix4(matrix.compose(new Vector3(box.x, box.base, box.z), turn.setFromAxisAngle(up, box.angle), new Vector3(box.width, box.height, box.depth))),
  );
  const geometry = mergeGeometries(parts);
  for (const part of [unit, ...parts]) {
    part.dispose();
  }
  return geometry;
}

/** Tiny dim windows and red aircraft lights, a few pixels each whatever the distance, so they stay crisp. */
function skylineLights(layout: Skyline, uniforms: Record<string, { value: unknown }>): Points {
  const windowTint = new Color(0x8a6a3c);
  const beaconTint = new Color(0xff2a1a);
  const positions: number[] = [];
  const tints: number[] = [];
  const sizes: number[] = [];
  const blinks: number[] = [];
  const add = (spot: Vec3, colour: Color, size: number, blink: number) => {
    positions.push(spot.x, spot.y, spot.z);
    tints.push(colour.r, colour.g, colour.b);
    sizes.push(size);
    blinks.push(blink);
  };
  for (const tower of layout.towers) {
    tower.windows.forEach((spot) => add(spot, windowTint, 1.5, 0));
    if (tower.beacon) {
      add(tower.beacon, beaconTint, 2.6, 1);
    }
  }
  const geometry = geometryOf({ position: [positions, 3], tint: [tints, 3], size: [sizes, 1], blink: [blinks, 1] });
  return new Points(geometry, new ShaderMaterial({ vertexShader: LIGHT_VERTEX, fragmentShader: LIGHT_FRAGMENT, uniforms }));
}

/**
 * A distant skyline standing on the horizon all around: dark merged silhouettes fading with distance, a few dim
 * windows and blinking aircraft lights. Never clickable. Returns the lights' uniforms, to move the blink along.
 */
function skyline(scene: Scene, farthest: number, pixelRatio: number): { time: { value: number }; power: { value: number }; horizon: { value: Color } } {
  const layout = layoutSkyline(farthest);
  const haze = { hazeNear: { value: layout.near * 0.9 }, hazeFar: { value: layout.far * 1.1 }, horizon: { value: new Color(HORIZON) } };
  const towers = new Mesh(
    towerGeometry(layout),
    new ShaderMaterial({ vertexShader: TOWER_VERTEX, fragmentShader: TOWER_FRAGMENT, uniforms: { ...haze, silhouette: { value: new Color(0x03050f) } } }),
  );
  const lightUniforms = { ...haze, time: { value: 0 }, pixelRatio: { value: pixelRatio }, power: { value: 1 } };
  scene.add(towers, skylineLights(layout, lightUniforms));
  return lightUniforms;
}

export interface Atmosphere {
  /** Moves the stars' twinkle along; `seconds` stays still when motion is reduced. */
  update(seconds: number): void;
  /** The sky, fog, ground and light `share` of the way from night (0: the page's own palette) to first light (1). */
  setSky(share: number): void;
  /** The street lamps' and the skyline's lights at `level`: 1 normally, near 0 in a power cut. */
  setPower(level: number): void;
}

function setSrgb(colour: Color, [r, g, b]: Rgb, scale = 1): void {
  colour.setRGB(r * scale, g * scale, b * scale, SRGBColorSpace);
}

/**
 * Everything around the buildings: sky, stars, moon, fog, light, endless ground, streets, lamps and a far skyline.
 * `viewDistance` is how far the opening view stands from the city, so the fog is light at that distance;
 * `farthest` is the farthest the camera may go, so the skyline always stands beyond it.
 */
export function addAtmosphere(
  scene: Scene,
  plan: CityPlan,
  options: { viewDistance: number; farthest: number; pixelRatio: number; districts: readonly { name: string; path: string }[] },
): Atmosphere {
  const fog = new FogExp2(HORIZON, 0.42 / options.viewDistance);
  scene.fog = fog;
  const hemisphere = new HemisphereLight(0x5b6cc0, 0x0b0e1f, 2.4);
  scene.add(hemisphere);
  const moonLight = new DirectionalLight(0xc0ccff, MOON_LIGHT);
  moonLight.position.copy(MOON_DIRECTION).multiplyScalar(100);
  const fill = new DirectionalLight(0xffb36b, 0.35);
  fill.position.set(30, 20, 80);
  scene.add(moonLight, fill);
  const field = stars(options.pixelRatio);
  const dome = sky();
  const moonSprite = moon();
  scene.add(dome, field.points, moonSprite);
  const floors = ground(scene, plan);
  scene.add(...districtSigns(plan, options.districts));
  const lamps = streetLamps(scene, plan);
  const lights = skyline(scene, options.farthest, options.pixelRatio);

  // Made once: changing the sky every frame of a replay allocates nothing.
  const now = newSky();
  const groundBase = new Color(GROUND);
  const scratch = new Color();
  const uniforms = dome.material.uniforms;
  return {
    update(seconds) {
      field.material.uniforms.time.value = seconds;
      lights.time.value = seconds;
    },
    setSky(share) {
      skyAt(share, now);
      setSrgb(uniforms.top.value, now.top);
      setSrgb(uniforms.middle.value, now.middle);
      setSrgb(uniforms.horizon.value, now.horizon);
      setSrgb(uniforms.dawnGlow.value, now.glow, now.glowStrength);
      uniforms.moonGlow.value.setHex(MOON_GLOW).multiplyScalar(now.moon);
      fog.color.copy(uniforms.horizon.value);
      lights.horizon.value.copy(uniforms.horizon.value);
      setSrgb(floors.floor.color, now.ground);
      // The plaza's rim is the ground's own colour: tinted by the same factor, it stays seamless.
      setSrgb(scratch, now.ground);
      floors.plaza.color.setRGB(scratch.r / groundBase.r, scratch.g / groundBase.g, scratch.b / groundBase.b);
      setSrgb(hemisphere.color, now.hemisphereSky);
      setSrgb(hemisphere.groundColor, now.hemisphereGround);
      hemisphere.intensity = now.hemisphereIntensity;
      moonLight.intensity = MOON_LIGHT * now.moon;
      moonSprite.material.color.setHex(MOON_COLOUR).multiplyScalar(now.moon);
      field.material.uniforms.visibility.value = now.stars;
    },
    setPower(level) {
      lights.power.value = level;
      for (const lamp of lamps) {
        lamp.material.color.copy(lamp.colour).multiplyScalar(level);
      }
    },
  };
}
