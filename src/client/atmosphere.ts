import {
  AdditiveBlending,
  BackSide,
  BoxGeometry,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  FogExp2,
  HemisphereLight,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  Object3D,
  PlaneGeometry,
  Points,
  PointsMaterial,
  type Scene,
  ShaderMaterial,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  Vector3,
} from 'three';
import type { CityPlan, CityStreet } from '../city-layout.ts';
import { seeded } from '../random.ts';
import { districtTexture, glowTexture, moonTexture } from './textures.ts';

/** Where the moon hangs: low, behind the city and a little to the left, as seen from the opening view. */
export const MOON_DIRECTION = new Vector3(-0.34, 0.2, -0.92).normalize();
const SKY_RADIUS = 2400;
const HORIZON = 0x1d2450;
const FOG = 0x161d42;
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
varying vec3 vDirection;
void main() {
  vec3 direction = normalize(vDirection);
  float height = max(direction.y, 0.0);
  vec3 colour = mix(horizon, middle, smoothstep(0.0, 0.22, height));
  colour = mix(colour, top, smoothstep(0.22, 0.85, height));
  float towardsMoon = max(dot(direction, moonDirection), 0.0);
  colour += moonGlow * (pow(towardsMoon, 18.0) * 0.5 + pow(towardsMoon, 4.0) * 0.06);
  gl_FragColor = vec4(colour, 1.0);
  #include <colorspace_fragment>
}`;

/** The night sky: deep blue overhead, lighter at the horizon, a little brighter around the moon. */
function sky(): Mesh {
  const material = new ShaderMaterial({
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_FRAGMENT,
    side: BackSide,
    depthWrite: false,
    uniforms: {
      top: { value: new Color(0x03050e) },
      middle: { value: new Color(0x0a1130) },
      horizon: { value: new Color(HORIZON) },
      moonGlow: { value: new Color(0x4c5276) },
      moonDirection: { value: MOON_DIRECTION },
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
varying float vAlpha;
void main() {
  float glow = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5));
  gl_FragColor = vec4(vec3(0.87, 0.9, 1.0) * glow * vAlpha, 1.0);
}`;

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
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('size', new Float32BufferAttribute(sizes, 1));
  geometry.setAttribute('phase', new Float32BufferAttribute(phases, 1));
  const material = new ShaderMaterial({
    vertexShader: STAR_VERTEX,
    fragmentShader: STAR_FRAGMENT,
    uniforms: { time: { value: 0 }, pixelRatio: { value: pixelRatio } },
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
  });
  const points = new Points(geometry, material);
  points.renderOrder = -1;
  return { points, material };
}

function moon(): Sprite {
  const sprite = new Sprite(new SpriteMaterial({ map: moonTexture(), color: 0xb9b6aa, fog: false, depthWrite: false, transparent: true }));
  sprite.position.copy(MOON_DIRECTION).multiplyScalar(SKY_RADIUS * 0.8);
  sprite.scale.setScalar(460);
  sprite.renderOrder = -1;
  return sprite;
}

/** The ground, a slightly lighter plaza under the city, streets with dashed centre lines, and district names. */
function ground(scene: Scene, plan: CityPlan): void {
  const floor = new Mesh(new PlaneGeometry(SKY_RADIUS * 2, SKY_RADIUS * 2).rotateX(-Math.PI / 2), new MeshLambertMaterial({ color: 0x080c1d }));
  scene.add(floor);
  const { minX, maxX, minZ, maxZ } = plan.bounds;
  const plaza = new Mesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new MeshLambertMaterial({ color: 0x0e1430 }));
  plaza.position.set((minX + maxX) / 2, 0.03, (minZ + maxZ) / 2 + 4);
  plaza.scale.set(maxX - minX + 16, 1, maxZ - minZ + 24);
  scene.add(plaza);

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

/** Street lamps along every street: a pole, a bright head, a soft glow and a pool of light on the ground. */
function streetLamps(scene: Scene, plan: CityPlan): void {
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
  const haloGeometry = new BufferGeometry();
  haloGeometry.setAttribute('position', new Float32BufferAttribute(halo, 3));
  const halos = new Points(
    haloGeometry,
    new PointsMaterial({ map: glow, color: 0xffbf6b, size: 5, transparent: true, opacity: 0.7, blending: AdditiveBlending, depthWrite: false }),
  );
  scene.add(poles, heads, pools, halos);
}

/** Dark silhouettes far beyond the city, with a few dim windows: a skyline, never clickable. */
function skyline(scene: Scene, nearest: number): void {
  const random = seeded(7_919);
  const count = 140;
  const towers = new InstancedMesh(new BoxGeometry(1, 1, 1).translate(0, 0.5, 0), new MeshBasicMaterial({ color: 0x070a19 }), count);
  const lights: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2 + random() * 0.04;
    const distance = nearest + random() * nearest * 0.9;
    const width = 6 + random() * 12;
    const height = 8 + random() * 26 + (distance / nearest - 1) * 30;
    const position = new Vector3(Math.sin(angle) * distance, 0, Math.cos(angle) * distance);
    setInstance(towers, index, position, new Vector3(width, height, width), angle);
    const inward = position.clone().normalize().multiplyScalar(-(width / 2 + 0.2));
    const across = new Vector3(Math.cos(angle), 0, -Math.sin(angle));
    for (let light = 0; light < 5; light += 1) {
      const spot = position.clone().add(inward).addScaledVector(across, (random() - 0.5) * width * 0.8);
      lights.push(spot.x, 2 + random() * (height - 3), spot.z);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(lights, 3));
  const windows = new Points(geometry, new PointsMaterial({ color: 0x9c7a48, size: 0.9, transparent: true, opacity: 0.8 }));
  scene.add(towers, windows);
}

export interface Atmosphere {
  /** Moves the stars' twinkle along; `seconds` stays still when motion is reduced. */
  update(seconds: number): void;
}

/**
 * Everything around the buildings: sky, stars, moon, fog, light, ground, streets, lamps and a far skyline.
 * `viewDistance` is how far the opening view stands from the city, so the fog is light at that distance;
 * `farthest` is the farthest the camera may go, so the skyline always stands beyond it.
 */
export function addAtmosphere(
  scene: Scene,
  plan: CityPlan,
  options: { viewDistance: number; farthest: number; pixelRatio: number; districts: readonly { name: string; path: string }[] },
): Atmosphere {
  scene.fog = new FogExp2(FOG, 0.42 / options.viewDistance);
  scene.add(new HemisphereLight(0x5b6cc0, 0x0b0e1f, 2.4));
  const moonLight = new DirectionalLight(0xc0ccff, 1.6);
  moonLight.position.copy(MOON_DIRECTION).multiplyScalar(100);
  const fill = new DirectionalLight(0xffb36b, 0.35);
  fill.position.set(30, 20, 80);
  scene.add(moonLight, fill);
  const field = stars(options.pixelRatio);
  scene.add(sky(), field.points, moon());
  ground(scene, plan);
  scene.add(...districtSigns(plan, options.districts));
  streetLamps(scene, plan);
  skyline(scene, options.farthest + 30);
  return {
    update(seconds) {
      field.material.uniforms.time.value = seconds;
    },
  };
}
