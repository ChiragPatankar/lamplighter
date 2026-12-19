/**
 * The 3D night city's layout: which files share a building, how tall each building is, where every window sits.
 * Pure (no Node, no DOM, no three.js), so the page and the tests use the same plan.
 *
 * Units are metres, more or less: x runs along the streets, y is up, and +z points at the camera's start, so every
 * building's front facade (the one with the file windows) faces +z.
 */
import { trimStartWhere } from './text.ts';

export const MAX_FILES_PER_BUILDING = 24;
export const WINDOWS_PER_FLOOR = 4;
export const MIN_FLOORS = 2;
export const FLOOR_HEIGHT = 1.4;
export const WINDOW_PITCH = 1.15;
export const WINDOW_WIDTH = 0.66;
export const WINDOW_HEIGHT = 0.82;
/** The ground floor below the first row of file windows: doors and shop fronts. */
export const GROUND_FLOOR = 1.1;
const ROOF = 0.45;
const SIDE_MARGIN = 0.55;
const BUILDING_GAP = 1.5;
/** Room between a row's front facades and the next row's backs: the camera stands here to face a building. */
export const STREET_WIDTH = 15;
const DISTRICT_GAP = 7;
const MAX_PER_ROW = 9;
/** How far in front of a facade the camera stops, at most. */
const MAX_VIEW_DISTANCE = STREET_WIDTH - 2.5;

export interface LayoutDistrict {
  name: string;
}

export interface LayoutFile {
  path: string;
  /** Index into the districts. */
  district: number;
}

/** Files that share a building: one district, one first letter, at most MAX_FILES_PER_BUILDING. */
export interface BuildingGroup {
  district: number;
  /** "A" to "Z", or "#" for a name that does not start with a letter. */
  letter: string;
  /** 1-based; a big letter group is split into neighbouring parts. */
  part: number;
  parts: number;
  /** File indices, in window order. */
  files: number[];
}

export interface WindowSlot {
  file: number;
  /** 0 is the top floor. */
  floor: number;
  column: number;
  x: number;
  y: number;
  z: number;
}

export interface CityBuilding extends BuildingGroup {
  index: number;
  columns: number;
  floors: number;
  /** Centre of the footprint. */
  x: number;
  z: number;
  width: number;
  depth: number;
  height: number;
  /** z of the front facade. */
  front: number;
  windows: WindowSlot[];
}

export interface CityStreet {
  x1: number;
  x2: number;
  /** The street's centre line, in front of a row. */
  z: number;
  width: number;
}

export interface DistrictSign {
  district: number;
  /** Where the name ends: at the right end of the district's front row. */
  x: number;
  z: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface CameraView {
  position: Vec3;
  target: Vec3;
}

export interface CityPlan {
  buildings: CityBuilding[];
  streets: CityStreet[];
  signs: DistrictSign[];
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Distance from the centre (0, 0) to the farthest building corner. */
  radius: number;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function sortKey(path: string): string {
  return trimStartWhere(baseName(path), (char) => char === '_').toLowerCase();
}

/** The building letter for a path: its file name's first letter, ignoring leading underscores. */
export function letterOf(path: string): string {
  const first = sortKey(path).charAt(0).toUpperCase();
  return first >= 'A' && first <= 'Z' ? first : '#';
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** Splits `files` into the fewest near-equal parts of at most MAX_FILES_PER_BUILDING. */
function splitGroup(district: number, letter: string, files: readonly number[]): BuildingGroup[] {
  const parts = Math.max(1, Math.ceil(files.length / MAX_FILES_PER_BUILDING));
  const size = Math.ceil(files.length / parts);
  return Array.from({ length: parts }, (_, index) => ({
    district,
    letter,
    part: index + 1,
    parts,
    files: files.slice(index * size, (index + 1) * size),
  }));
}

/** Files grouped into buildings: district by district, then by letter (A to Z, then #), files by name. */
export function groupBuildings(districtCount: number, files: readonly LayoutFile[]): BuildingGroup[] {
  const groups: BuildingGroup[] = [];
  for (let district = 0; district < districtCount; district += 1) {
    const byLetter = new Map<string, number[]>();
    files.forEach((file, index) => {
      if (file.district === district) {
        const letter = letterOf(file.path);
        byLetter.set(letter, [...(byLetter.get(letter) ?? []), index]);
      }
    });
    const letters = [...byLetter.keys()].sort((a, b) => compareText(a === '#' ? '~' : a, b === '#' ? '~' : b));
    for (const letter of letters) {
      const members = [...(byLetter.get(letter) ?? [])].sort(
        (a, b) => compareText(sortKey(files[a].path), sortKey(files[b].path)) || compareText(files[a].path, files[b].path),
      );
      groups.push(...splitGroup(district, letter, members));
    }
  }
  return groups;
}

/** The same small hash every time, so a building keeps its depth from one ledger to the next. */
export function hashText(text: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16_777_619) >>> 0;
  }
  return hash;
}

/** A building's size: up to four windows a floor on the front, at least two floors. */
export function buildingShape(fileCount: number): { columns: number; floors: number } {
  const columns = Math.max(2, Math.min(WINDOWS_PER_FLOOR, fileCount));
  return { columns, floors: Math.max(MIN_FLOORS, Math.ceil(fileCount / columns)) };
}

function shaped(group: BuildingGroup, index: number, districtName: string): Omit<CityBuilding, 'x' | 'z' | 'front' | 'windows'> {
  const { columns, floors } = buildingShape(group.files.length);
  const depth = 3.2 + (hashText(`${districtName}/${group.letter}${group.part}`) % 4) * 0.45;
  return {
    ...group,
    index,
    columns,
    floors,
    width: columns * WINDOW_PITCH + 2 * SIDE_MARGIN,
    depth,
    height: GROUND_FLOOR + floors * FLOOR_HEIGHT + ROOF,
  };
}

/** Where each file's window sits on the front facade: filled from the top floor down, left to right. */
function windowSlots(building: Omit<CityBuilding, 'windows'>): WindowSlot[] {
  const left = building.x - building.width / 2 + SIDE_MARGIN;
  return building.files.map((file, order) => {
    const floor = Math.floor(order / building.columns);
    const column = order % building.columns;
    return {
      file,
      floor,
      column,
      x: left + (column + 0.5) * WINDOW_PITCH,
      y: GROUND_FLOOR + (building.floors - floor - 0.5) * FLOOR_HEIGHT,
      z: building.front + 0.02,
    };
  });
}

type Row = { district: number; buildings: ReturnType<typeof shaped>[] };

/** A district's buildings in rows of at most MAX_PER_ROW, the rows as even as possible. */
function districtRows(district: number, buildings: ReturnType<typeof shaped>[]): Row[] {
  const count = Math.ceil(buildings.length / MAX_PER_ROW);
  const perRow = Math.ceil(buildings.length / Math.max(1, count));
  const rows: Row[] = [];
  for (let start = 0; start < buildings.length; start += perRow) {
    rows.push({ district, buildings: buildings.slice(start, start + perRow) });
  }
  return rows;
}

function rowWidth(row: Row): number {
  return row.buildings.reduce((sum, building) => sum + building.width, 0) + BUILDING_GAP * (row.buildings.length - 1);
}

function emptyPlan(): CityPlan {
  return { buildings: [], streets: [], signs: [], bounds: { minX: -10, maxX: 10, minZ: -10, maxZ: 10 }, radius: 14 };
}

/**
 * Lays the city out in rows, like the 2D map: the first district's rows at the back, the last district's in front,
 * a street in front of every row and a wider one between districts. The plan is centred on (0, 0).
 */
export function layoutCity3d(districts: readonly LayoutDistrict[], files: readonly LayoutFile[]): CityPlan {
  const groups = groupBuildings(districts.length, files);
  if (groups.length === 0) {
    return emptyPlan();
  }
  const shapes = groups.map((group, index) => shaped(group, index, districts[group.district]?.name ?? ''));
  const rows = districts.flatMap((_, district) => districtRows(district, shapes.filter((shape) => shape.district === district)));

  const buildings: CityBuilding[] = [];
  const streets: CityStreet[] = [];
  const signs: DistrictSign[] = [];
  let front = 0;
  rows.forEach((row, rowIndex) => {
    if (rowIndex > 0) {
      const changed = rows[rowIndex - 1].district !== row.district;
      front += Math.max(...row.buildings.map((building) => building.depth)) + STREET_WIDTH + (changed ? DISTRICT_GAP : 0);
    }
    const width = rowWidth(row);
    let x = -width / 2;
    for (const shape of row.buildings) {
      const placed = { ...shape, x: x + shape.width / 2, z: front - shape.depth / 2, front };
      buildings.push({ ...placed, windows: windowSlots(placed) });
      x += shape.width + BUILDING_GAP;
    }
    streets.push({ x1: -width / 2 - 4, x2: width / 2 + 4, z: front + STREET_WIDTH / 2, width: STREET_WIDTH - 3 });
    const last = rowIndex === rows.length - 1 || rows[rowIndex + 1].district !== row.district;
    if (last) {
      signs.push({ district: row.district, x: width / 2 + 1, z: front + 2.4 });
    }
  });
  return centred(buildings.sort((a, b) => a.index - b.index), streets, signs);
}

/** Moves everything so the city's footprint is centred on (0, 0). */
function centred(buildings: CityBuilding[], streets: CityStreet[], signs: DistrictSign[]): CityPlan {
  const minZ = Math.min(...buildings.map((building) => building.z - building.depth / 2));
  const maxZ = Math.max(...buildings.map((building) => building.front));
  const shift = -(minZ + maxZ) / 2;
  const moved = buildings.map((building) => ({
    ...building,
    z: building.z + shift,
    front: building.front + shift,
    windows: building.windows.map((slot) => ({ ...slot, z: slot.z + shift })),
  }));
  const minX = Math.min(...moved.map((building) => building.x - building.width / 2));
  const maxX = Math.max(...moved.map((building) => building.x + building.width / 2));
  const radius = Math.max(...moved.map((building) => Math.hypot(Math.abs(building.x) + building.width / 2, Math.abs(building.z) + building.depth / 2)));
  return {
    buildings: moved,
    streets: streets.map((street) => ({ ...street, z: street.z + shift })),
    signs: signs.map((sign) => ({ ...sign, z: sign.z + shift })),
    bounds: { minX, maxX, minZ: minZ + shift, maxZ: maxZ + shift },
    radius,
  };
}

/** The opening view: the whole city, from above the front street; further back on a narrow (portrait) screen. */
export function homeView(plan: CityPlan, aspect = 1.6): CameraView {
  const narrow = Math.max(1, (1.25 / Math.max(0.3, aspect)) ** 0.75);
  const distance = Math.max(30, plan.radius * 1.85) * narrow;
  return {
    position: { x: plan.radius * 0.16, y: distance * 0.44, z: distance * 0.9 + plan.radius * 0.2 },
    target: { x: 0, y: 3, z: plan.radius * 0.2 },
  };
}

/** Standing in the street, facing a building's front facade, close enough to click its windows. */
export function facadeView(building: CityBuilding): CameraView {
  const windowsTop = GROUND_FLOOR + building.floors * FLOOR_HEIGHT;
  const middle = (GROUND_FLOOR + windowsTop) / 2;
  const span = Math.max(building.width * 1.3, windowsTop - GROUND_FLOOR + 1.6);
  const distance = Math.min(MAX_VIEW_DISTANCE, Math.max(7, span * 1.5));
  return {
    position: { x: building.x, y: middle + 1.1, z: building.front + distance },
    target: { x: building.x, y: middle, z: building.front },
  };
}
