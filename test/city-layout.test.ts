import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildingShape,
  type CityPlan,
  facadeView,
  groupBuildings,
  homeView,
  layoutCity3d,
  letterOf,
  MAX_FILES_PER_BUILDING,
  STREET_WIDTH,
  WINDOWS_PER_FLOOR,
} from '../src/city-layout.ts';

const DISTRICTS = [{ name: 'The Workshops' }, { name: 'The Old Town' }];

/** A night like ramda's: 110 internal files and 259 top-level ones, with a crowd of names starting with "p". */
function bigNight(): { path: string; district: number }[] {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  return Array.from({ length: 369 }, (_, index) => {
    const letter = index >= 330 ? 'p' : letters[(index * 7) % letters.length];
    const name = `${letter}name${index}`;
    return index < 110 ? { path: `source/internal/_${name}.js`, district: 0 } : { path: `source/${name}.js`, district: 1 };
  });
}

function placedFiles(plan: CityPlan): number[] {
  return plan.buildings.flatMap((building) => building.windows.map((slot) => slot.file));
}

test('a building is named by the first letter of its file names, ignoring a leading underscore', () => {
  assert.equal(letterOf('source/add.js'), 'A');
  assert.equal(letterOf('source/internal/_curry1.js'), 'C');
  assert.equal(letterOf('source/internal/__proto.js'), 'P');
  assert.equal(letterOf('Zip.js'), 'Z');
  assert.equal(letterOf('source/3d.js'), '#');
  assert.equal(letterOf('source/über.js'), '#');
  assert.equal(letterOf('source/_.js'), '#');
});

test('files are grouped by district, then by letter, and sorted by name inside a building', () => {
  const files = [
    { path: 'source/adjust.js', district: 1 },
    { path: 'source/internal/_curry1.js', district: 0 },
    { path: 'source/add.js', district: 1 },
    { path: 'source/internal/_arity.js', district: 0 },
    { path: 'source/all.js', district: 1 },
    { path: 'source/internal/_curry2.js', district: 0 },
    { path: 'source/2.js', district: 1 },
    { path: 'source/zip.js', district: 1 },
  ];
  const groups = groupBuildings(2, files);

  assert.deepEqual(
    groups.map((group) => [group.district, group.letter, group.files.map((file) => files[file].path.slice(files[file].path.lastIndexOf('/') + 1))]),
    [
      [0, 'A', ['_arity.js']],
      [0, 'C', ['_curry1.js', '_curry2.js']],
      [1, 'A', ['add.js', 'adjust.js', 'all.js']],
      [1, 'Z', ['zip.js']],
      [1, '#', ['2.js']],
    ],
  );
});

test('a letter with more than 24 files is split into neighbouring buildings of near-equal size', () => {
  const files = (count: number) => Array.from({ length: count }, (_, index) => ({ path: `source/a${String(index).padStart(3, '0')}.js`, district: 0 }));

  assert.deepEqual(groupBuildings(1, files(24)).map((group) => group.files.length), [24]);
  assert.deepEqual(groupBuildings(1, files(25)).map((group) => group.files.length), [13, 12]);
  assert.deepEqual(groupBuildings(1, files(30)).map((group) => [group.part, group.parts, group.files.length]), [
    [1, 2, 15],
    [2, 2, 15],
  ]);
  assert.deepEqual(groupBuildings(1, files(49)).map((group) => group.files.length), [17, 17, 15]);
  // The split keeps the names in order: the first building ends where the second begins.
  const [first, second] = groupBuildings(1, files(30));
  assert.equal(first.files.at(-1), 14);
  assert.equal(second.files[0], 15);
});

test('floors hold up to four file windows, and every building has at least two floors', () => {
  assert.deepEqual(buildingShape(1), { columns: 2, floors: 2 });
  assert.deepEqual(buildingShape(3), { columns: 3, floors: 2 });
  assert.deepEqual(buildingShape(4), { columns: 4, floors: 2 });
  assert.deepEqual(buildingShape(9), { columns: 4, floors: 3 });
  assert.deepEqual(buildingShape(24), { columns: 4, floors: 6 });

  const plan = layoutCity3d(DISTRICTS, bigNight());
  for (const building of plan.buildings) {
    assert.equal(building.windows.length, building.files.length);
    assert.ok(building.files.length <= MAX_FILES_PER_BUILDING);
    assert.ok(building.columns <= WINDOWS_PER_FLOOR && building.floors >= 2);
    assert.ok(building.height > building.floors * 1.2);
    for (const slot of building.windows) {
      assert.ok(slot.floor < building.floors && slot.column < building.columns);
      // On the front facade, inside the building's width and height.
      assert.ok(slot.z > building.front && slot.z - building.front < 0.1);
      assert.ok(Math.abs(slot.x - building.x) < building.width / 2);
      assert.ok(slot.y > 0 && slot.y < building.height);
    }
  }
});

test('every file has exactly one window, in about forty to fifty buildings for a night of 369 files', () => {
  const files = bigNight();
  const plan = layoutCity3d(DISTRICTS, files);

  assert.deepEqual(
    placedFiles(plan).sort((a, b) => a - b),
    files.map((_, index) => index),
  );
  assert.ok(plan.buildings.length >= 40 && plan.buildings.length <= 55, `${plan.buildings.length} buildings`);
  assert.deepEqual(
    plan.buildings.map((building) => building.index),
    plan.buildings.map((_, index) => index),
  );
});

test('the layout is the same every time, whatever order the files come in', () => {
  const files = bigNight();
  const plan = layoutCity3d(DISTRICTS, files);
  assert.deepEqual(layoutCity3d(DISTRICTS, files), plan);

  const reversed = [...files].reverse();
  const again = layoutCity3d(DISTRICTS, reversed);
  const paths = (layout: CityPlan, list: typeof files) => layout.buildings.map((building) => building.files.map((file) => list[file].path));
  assert.deepEqual(paths(again, reversed), paths(plan, files));
});

test('buildings never overlap, each district has its rows, and the first district stands at the back', () => {
  const plan = layoutCity3d(DISTRICTS, bigNight());
  const { buildings } = plan;
  for (const [index, a] of buildings.entries()) {
    for (const b of buildings.slice(index + 1)) {
      const apart = Math.abs(a.x - b.x) >= (a.width + b.width) / 2 || Math.abs(a.z - b.z) >= (a.depth + b.depth) / 2;
      assert.ok(apart, `${a.letter}${a.part} and ${b.letter}${b.part}`);
    }
  }
  const backOf = (district: number) => Math.max(...buildings.filter((building) => building.district === district).map((building) => building.front));
  const frontOf = (district: number) => Math.min(...buildings.filter((building) => building.district === district).map((building) => building.z - building.depth / 2));
  assert.ok(backOf(0) < frontOf(1));
  assert.equal(plan.signs.length, 2);
  assert.ok(plan.streets.length >= 3);
});

test('the camera faces a building from its street, and the opening view takes in the whole city', () => {
  const plan = layoutCity3d(DISTRICTS, bigNight());
  for (const building of plan.buildings) {
    const view = facadeView(building);
    assert.equal(view.position.x, building.x);
    assert.equal(view.target.z, building.front);
    const distance = view.position.z - building.front;
    assert.ok(distance > 5 && distance < STREET_WIDTH, `${distance}`);
    assert.ok(view.position.y > view.target.y);
  }
  const home = homeView(plan);
  const { position, target } = home;
  assert.ok(position.z > plan.bounds.maxZ + 20);
  assert.ok(Math.hypot(position.x - target.x, position.y - target.y, position.z - target.z) > plan.radius * 1.8);
  assert.ok(position.y > 20);
  // A portrait phone stands further back.
  assert.ok(homeView(plan, 0.5).position.z > home.position.z);
});

test('an empty night still has a plan', () => {
  const plan = layoutCity3d([], []);
  assert.deepEqual(plan.buildings, []);
  assert.ok(plan.radius > 0);
});
