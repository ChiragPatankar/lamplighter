import {
  BoxGeometry,
  type BufferGeometry,
  Color,
  CylinderGeometry,
  EdgesGeometry,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  Object3D,
  OctahedronGeometry,
  PlaneGeometry,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
} from 'three';
import { type CityData, type CityStatus, statusAt } from '../city-data.ts';
import {
  type CityBuilding,
  type CityPlan,
  FLOOR_HEIGHT,
  GROUND_FLOOR,
  hashText,
  WINDOW_HEIGHT,
  WINDOW_WIDTH,
  type WindowSlot,
} from '../city-layout.ts';
import { seeded } from '../random.ts';
import { signTexture } from './textures.ts';

const STATUS_COLOURS: Readonly<Record<CityStatus, Color>> = {
  // A little under full amber: with the bloom on top it reads as the 2D map's #ffb547, not as yellow.
  lit: new Color(0xffb547).multiplyScalar(0.86),
  held: new Color(0xff5a4e),
  in_progress: new Color(0x7fb2ff),
  deferred: new Color(0x5d4b91),
  pending: new Color(0x1c2442),
};
const HOVER = new Color(0xfff1d0);
const SELECTED = new Color(0xffffff);
const BODY_COLOURS = [0x161d3d, 0x1a2245, 0x131a37, 0x1d2549];
const DARK_GLASS = new Color(0x0f152c);
const DECO_COLOURS = [DARK_GLASS, DARK_GLASS, DARK_GLASS, DARK_GLASS, new Color(0x222b52), new Color(0x4a3a2a)];
const HIDDEN = new Matrix4().makeScale(0, 0, 0);
const DECO_PITCH = 1.05;
const BEACON = new Color(0xff3a30);
/** How long a window flickers when the replay reaches the moment its file was held, in seconds. */
const FLICKER_SECONDS = 0.7;

type Triple = [number, number, number];

interface Part {
  position: Triple;
  scale?: Triple;
  rotationY?: number;
  colour?: Color;
}

const dummy = new Object3D();
const scratch = new Color();

/** One InstancedMesh for many small parts that share a geometry and a material. */
function instanced(geometry: BufferGeometry, material: Material, parts: readonly Part[]): InstancedMesh {
  const mesh = new InstancedMesh(geometry, material, Math.max(1, parts.length));
  mesh.count = parts.length;
  parts.forEach((part, index) => {
    dummy.position.set(...part.position);
    dummy.rotation.set(0, part.rotationY ?? 0, 0);
    dummy.scale.set(...(part.scale ?? [1, 1, 1]));
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
    if (part.colour) {
      mesh.setColorAt(index, part.colour);
    }
  });
  return mesh;
}

/** Small parts that sit on some files' windows (a lamp, a marker) and show only while their file is lit. */
class WindowParts {
  readonly mesh: InstancedMesh;
  private readonly instances = new Map<number, { index: number; matrix: Matrix4 }>();

  constructor(geometry: BufferGeometry, colour: Color, slots: readonly WindowSlot[], offset: Triple) {
    this.mesh = new InstancedMesh(geometry, new MeshBasicMaterial({ color: colour }), Math.max(1, slots.length));
    this.mesh.count = slots.length;
    this.mesh.frustumCulled = false;
    slots.forEach((slot, index) => {
      const matrix = new Matrix4().makeTranslation(slot.x + offset[0], slot.y + offset[1], slot.z + offset[2]);
      this.instances.set(slot.file, { index, matrix });
      this.mesh.setMatrixAt(index, HIDDEN);
    });
  }

  toggle(file: number, visible: boolean): void {
    const instance = this.instances.get(file);
    if (instance) {
      this.mesh.setMatrixAt(instance.index, visible ? instance.matrix : HIDDEN);
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }
}

/** Small dim windows on a building's sides and back, and a shop front on the ground floor: never files. */
function decoration(building: CityBuilding): Part[] {
  const random = seeded(hashText(`${building.letter}${building.part}`) + building.index);
  const pick = () => DECO_COLOURS[Math.floor(random() * DECO_COLOURS.length)];
  const parts: Part[] = [];
  const back = building.z - building.depth / 2 - 0.01;
  const sideColumns = Math.max(1, Math.floor((building.depth - 0.6) / DECO_PITCH));
  const sidePitch = (building.depth - 0.6) / sideColumns;
  const backColumns = building.windows.filter((slot) => slot.floor === 0);
  for (let floor = 0; floor < building.floors; floor += 1) {
    const y = GROUND_FLOOR + (floor + 0.5) * FLOOR_HEIGHT;
    for (let column = 0; column < sideColumns; column += 1) {
      const z = building.z - building.depth / 2 + 0.3 + (column + 0.5) * sidePitch;
      parts.push(
        { position: [building.x - building.width / 2 - 0.01, y, z], scale: [0.48, 0.66, 1], rotationY: -Math.PI / 2, colour: pick() },
        { position: [building.x + building.width / 2 + 0.01, y, z], scale: [0.48, 0.66, 1], rotationY: Math.PI / 2, colour: pick() },
      );
    }
    for (const slot of backColumns) {
      parts.push({ position: [slot.x, y, back], scale: [0.5, 0.66, 1], rotationY: Math.PI, colour: pick() });
    }
  }
  parts.push({ position: [building.x, GROUND_FLOOR * 0.42, building.front + 0.02], scale: [building.width - 1, 0.72, 1], colour: new Color(0x33261c) });
  return parts;
}

/** Ledges between floors and a cornice on the roof, so a building reads as floors from far away. */
function ledges(building: CityBuilding): Part[] {
  const parts: Part[] = [];
  for (let floor = 0; floor <= building.floors; floor += 1) {
    parts.push({ position: [building.x, GROUND_FLOOR + floor * FLOOR_HEIGHT - 0.04, building.z], scale: [building.width + 0.08, 0.07, building.depth + 0.08] });
  }
  parts.push({ position: [building.x, building.height - 0.26, building.z], scale: [building.width + 0.24, 0.26, building.depth + 0.24] });
  return parts;
}

/** Air conditioners and water tanks on the roof. */
function rooftop(building: CityBuilding): Part[] {
  const random = seeded(hashText(`roof${building.index}`));
  return Array.from({ length: 1 + Math.floor(random() * 2) }, () => {
    const size = 0.5 + random() * 0.7;
    const x = building.x + (random() - 0.5) * (building.width - size - 0.4);
    const z = building.z + (random() - 0.5) * (building.depth - size - 0.4) - 0.3;
    return { position: [x, building.height, z], scale: [size, 0.35 + random() * 0.5, size] };
  });
}

/** Where a mast stands on a tall building's roof; every other tall building has one. */
function mastSpot(building: CityBuilding): Triple {
  return [building.x + building.width / 2 - 0.5, building.height, building.z - building.depth / 4];
}

/** The city's buildings: bodies, file windows, decorations, signs, lamps and SonarQube markers, as few meshes as possible. */
export class CityBlocks {
  readonly group = new Group();
  readonly bodies: InstancedMesh;
  readonly windows: InstancedMesh;
  private readonly lamps: WindowParts;
  private readonly markers: WindowParts;
  private readonly outline: LineSegments;
  private readonly selection: Mesh<PlaneGeometry, MeshBasicMaterial>;
  private readonly beacons = new MeshBasicMaterial({ color: BEACON, transparent: true });
  /** Every light a power cut turns off, with its colour while the power is on. */
  private readonly lights: { material: MeshBasicMaterial; colour: Color }[] = [];
  /** Held windows flickering now, with when they started (-1: at the next frame). */
  private readonly flickering = new Map<number, number>();
  private seconds = 0;
  private power = 1;
  private readonly fileOfWindow: number[] = [];
  private readonly windowOfFile = new Map<number, number>();
  private readonly buildingOfFile = new Map<number, number>();
  private readonly shown: CityStatus[];
  private readonly pulsing = new Set<number>();
  private hovered = -1;
  private selected = -1;
  private wave = 0.5;

  constructor(
    private readonly plan: CityPlan,
    private readonly data: CityData,
  ) {
    this.shown = data.files.map((file) => file.status);
    const slots = plan.buildings.flatMap((building) => building.windows);
    this.bodies = instanced(
      new BoxGeometry(1, 1, 1).translate(0, 0.5, 0),
      new MeshLambertMaterial(),
      plan.buildings.map((building) => ({
        position: [building.x, 0, building.z],
        scale: [building.width, building.height, building.depth],
        colour: new Color(BODY_COLOURS[hashText(building.letter + building.part) % BODY_COLOURS.length]),
      })),
    );
    this.windows = this.buildWindows();
    this.lamps = new WindowParts(
      new SphereGeometry(0.075, 10, 8),
      new Color(1, 0.86, 0.5),
      slots.filter((slot) => data.files[slot.file].sabotage === 'survived'),
      [WINDOW_WIDTH / 2 - 0.13, -WINDOW_HEIGHT / 2 + 0.06, 0.09],
    );
    this.markers = new WindowParts(
      new OctahedronGeometry(0.1),
      new Color(0xff2f2f),
      slots.filter((slot) => data.files[slot.file].sonar?.status === 'issues'),
      [-WINDOW_WIDTH / 2 + 0.1, WINDOW_HEIGHT / 2 + 0.13, 0.08],
    );
    this.outline = new LineSegments(
      new EdgesGeometry(new BoxGeometry(1, 1, 1).translate(0, 0.5, 0)),
      new LineBasicMaterial({ color: 0xffb547, transparent: true, opacity: 0.75 }),
    );
    this.outline.visible = false;
    this.selection = new Mesh(
      new PlaneGeometry(WINDOW_WIDTH + 0.34, WINDOW_HEIGHT + 0.34),
      new MeshBasicMaterial({ color: 0xffe7b8, transparent: true, opacity: 0.6, depthWrite: false }),
    );
    this.selection.visible = false;
    this.group.add(this.bodies, this.windows, this.lamps.mesh, this.markers.mesh, this.outline, this.selection, ...this.details());
    for (const mesh of [this.windows, this.lamps.mesh, this.markers.mesh]) {
      this.addLight(mesh.material);
    }
    data.files.forEach((_, file) => this.refresh(file));
  }

  private addLight(material: Material | Material[]): void {
    if (material instanceof MeshBasicMaterial) {
      this.lights.push({ material, colour: material.color.clone() });
    }
  }

  /** Every window, lamp, marker and beacon at `level`: 1 normally, near 0 in a power cut. */
  setPower(level: number): void {
    this.power = level;
    for (const light of this.lights) {
      light.material.color.copy(light.colour).multiplyScalar(level);
    }
    this.beacons.color.copy(BEACON).multiplyScalar(level);
  }

  private buildWindows(): InstancedMesh {
    const parts: Part[] = [];
    for (const building of this.plan.buildings) {
      for (const slot of building.windows) {
        this.windowOfFile.set(slot.file, this.fileOfWindow.length);
        this.buildingOfFile.set(slot.file, building.index);
        this.fileOfWindow.push(slot.file);
        parts.push({ position: [slot.x, slot.y, slot.z], colour: STATUS_COLOURS.pending });
      }
    }
    return instanced(new PlaneGeometry(WINDOW_WIDTH, WINDOW_HEIGHT), new MeshBasicMaterial(), parts);
  }

  /** The parts nobody clicks: decorative windows, ledges, roof units, masts, beacons and rooftop signs. */
  private details(): Object3D[] {
    const { buildings } = this.plan;
    const tall = buildings.filter((building) => building.floors >= 5 && building.index % 2 === 0);
    const decorations = new MeshBasicMaterial();
    this.addLight(decorations);
    return [
      instanced(new PlaneGeometry(1, 1), decorations, buildings.flatMap(decoration)),
      instanced(new BoxGeometry(1, 1, 1), new MeshLambertMaterial({ color: 0x252e5a }), buildings.flatMap(ledges)),
      instanced(new BoxGeometry(1, 1, 1).translate(0, 0.5, 0), new MeshLambertMaterial({ color: 0x1e2650 }), buildings.flatMap(rooftop)),
      instanced(
        new CylinderGeometry(0.035, 0.05, 1, 5).translate(0, 0.5, 0),
        new MeshLambertMaterial({ color: 0x3a4472 }),
        tall.map((building) => ({ position: mastSpot(building), scale: [1, 2.4, 1] })),
      ),
      instanced(
        new SphereGeometry(0.09, 8, 6),
        this.beacons,
        tall.map((building) => {
          const [x, y, z] = mastSpot(building);
          return { position: [x, y + 2.45, z] };
        }),
      ),
      ...buildings.map((building) => this.sign(building)),
    ];
  }

  private sign(building: CityBuilding): Sprite {
    const sprite = new Sprite(new SpriteMaterial({ map: signTexture(building.letter, building.part, building.parts), transparent: true, alphaTest: 0.02 }));
    sprite.position.set(building.x, building.height + 1.15, building.z + building.depth / 4);
    sprite.scale.setScalar(1.45);
    return sprite;
  }

  /** The file a window instance shows, or -1. */
  fileAt(instance: number): number {
    return this.fileOfWindow[instance] ?? -1;
  }

  /** The building a file's window is on, or -1. */
  buildingOf(file: number): number {
    return this.buildingOfFile.get(file) ?? -1;
  }

  /** What the file's window shows right now. */
  statusOf(file: number): CityStatus {
    return this.shown[file] ?? 'pending';
  }

  /**
   * Shows the city `t` ms into the night, or as it ended; returns how many windows are lit. A window the replay reaches
   * at the moment its file was held flickers a moment first.
   */
  show(t: number, final: boolean): number {
    let lit = 0;
    const { files } = this.data;
    for (let index = 0; index < files.length; index += 1) {
      const status = final ? files[index].status : statusAt(files[index], t);
      if (this.shown[index] !== status) {
        if (status === 'held' && !final) {
          this.flickering.set(index, -1);
        }
        this.shown[index] = status;
        this.refresh(index);
      }
      lit += status === 'lit' ? 1 : 0;
    }
    return lit;
  }

  /** Highlights a file's window, or none for -1. */
  hover(file: number): void {
    if (file !== this.hovered) {
      const previous = this.hovered;
      this.hovered = file;
      this.paint(previous);
      this.paint(file);
    }
  }

  /** Selects a file's window with a pulsing frame, or none for -1. */
  select(file: number): void {
    const previous = this.selected;
    this.selected = file;
    this.paint(previous);
    this.paint(file);
    const window = this.windowOfFile.get(file);
    this.selection.visible = window !== undefined;
    if (window !== undefined) {
      const matrix = new Matrix4();
      this.windows.getMatrixAt(window, matrix);
      this.selection.position.setFromMatrixPosition(matrix);
      this.selection.position.z -= 0.012;
    }
  }

  /** Outlines a building, or nothing for -1. */
  outlineBuilding(index: number): void {
    const building = this.plan.buildings[index];
    this.outline.visible = building !== undefined;
    if (building) {
      this.outline.position.set(building.x, -0.05, building.z);
      this.outline.scale.set(building.width + 0.1, building.height + 0.1, building.depth + 0.1);
    }
  }

  /** Pulses work in progress and the selected window, and blinks the beacons. */
  animate(seconds: number, reducedMotion: boolean): void {
    this.wave = reducedMotion ? 0.6 : 0.5 + 0.5 * Math.sin(seconds * 3);
    this.seconds = seconds;
    for (const file of this.pulsing) {
      this.paint(file);
    }
    for (const [file, started] of this.flickering) {
      if (started < 0 && !reducedMotion) {
        this.flickering.set(file, seconds);
      } else if (started < 0 || seconds - started > FLICKER_SECONDS || this.shown[file] !== 'held') {
        this.flickering.delete(file);
      }
      this.paint(file);
    }
    if (this.selected >= 0) {
      this.paint(this.selected);
      this.selection.material.opacity = 0.3 + 0.5 * this.wave;
    }
    this.beacons.opacity = (reducedMotion || Math.sin(seconds * 2.2) > 0.4 ? 1 : 0.12) * Math.max(this.power, 0.25);
  }

  /** Brings a file's window, lamp and marker in line with what it shows now. */
  private refresh(file: number): void {
    const status = this.shown[file];
    if (status === 'in_progress') {
      this.pulsing.add(file);
    } else {
      this.pulsing.delete(file);
    }
    this.paint(file);
    this.lamps.toggle(file, status === 'lit');
    this.markers.toggle(file, status === 'lit');
  }

  private paint(file: number): void {
    const window = this.windowOfFile.get(file);
    if (window === undefined) {
      return;
    }
    const status = this.shown[file];
    scratch.copy(STATUS_COLOURS[status]);
    if (status === 'in_progress') {
      scratch.multiplyScalar(0.4 + 0.6 * this.wave);
    }
    const started = this.flickering.get(file);
    if (started !== undefined && started >= 0) {
      scratch.multiplyScalar(Math.floor((this.seconds - started) * 9) % 2 === 0 ? 1 : 0.2);
    }
    if (file === this.selected) {
      scratch.lerp(SELECTED, 0.2 + 0.4 * this.wave);
    } else if (file === this.hovered) {
      scratch.lerp(HOVER, 0.45);
    }
    this.windows.setColorAt(window, scratch);
    if (this.windows.instanceColor) {
      this.windows.instanceColor.needsUpdate = true;
    }
  }
}
