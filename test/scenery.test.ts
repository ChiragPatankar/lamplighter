import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUND_RADIUS, layoutSkyline, PLAZA_FEATHER, plazaFade, SKY_RADIUS, skylineRing } from '../src/scenery.ts';

test('the ground reaches far beyond any camera, inside the sky', () => {
  assert.ok(GROUND_RADIUS < SKY_RADIUS);
  // The farthest a camera goes, even for a city of thousands of files on a portrait screen, is under a thousand.
  assert.ok(GROUND_RADIUS > 2 * 1000);
});

test('the plaza fades smoothly into the ground, with rounded corners and no edge', () => {
  assert.equal(plazaFade(0, 0, 10, 20), 0);
  assert.equal(plazaFade(10, -20, 10, 20), 0);
  assert.equal(plazaFade(10 + PLAZA_FEATHER, 0, 10, 20), 1);
  assert.equal(plazaFade(0, -20 - PLAZA_FEATHER * 2, 10, 20), 1);
  assert.equal(plazaFade(10 + PLAZA_FEATHER / 2, 0, 10, 20), 0.5);
  // A corner is measured as a distance, not per axis: round, not square.
  const step = PLAZA_FEATHER / 2;
  assert.ok(plazaFade(10 + step, 20 + step, 10, 20) > plazaFade(10 + step, 0, 10, 20));
  assert.equal(plazaFade(10 + PLAZA_FEATHER * Math.SQRT1_2, 20 + PLAZA_FEATHER * Math.SQRT1_2, 10, 20), 1);
  let previous = 0;
  for (let x = 10; x <= 10 + PLAZA_FEATHER; x += 1) {
    const fade = plazaFade(x, 0, 10, 20);
    assert.ok(fade >= previous, 'never darkens on the way out');
    previous = fade;
  }
  assert.ok(plazaFade(10.5, 0, 10, 20) < 0.01, 'no step at the core');
  assert.ok(plazaFade(10 + PLAZA_FEATHER - 0.5, 0, 10, 20) > 0.99, 'no step at the rim');
});

test('the skyline stands well beyond the farthest camera and inside the ground, however big the city', () => {
  for (const farthest of [70, 275, 900, 5000]) {
    const { near, far } = skylineRing(farthest);
    assert.ok(near < far);
    assert.ok(far < GROUND_RADIUS * 0.85, `${farthest}: inside the ground`);
    assert.ok(near >= Math.min(farthest * 1.5, GROUND_RADIUS * 0.6), `${farthest}: beyond the camera`);
  }
});

test('the skyline stands on the ground all around, in varied towers, a few with windows or a red light', () => {
  const skyline = layoutSkyline(275);
  const { towers } = skyline;
  assert.deepEqual(layoutSkyline(275), skyline, 'the same every time');
  assert.ok(towers.length > 100);

  const angles = towers.map((tower) => Math.atan2(tower.boxes[0].x, tower.boxes[0].z)).sort((a, b) => a - b);
  const widestGap = Math.max(...angles.map((angle, index) => (angles[index + 1] ?? angles[0] + Math.PI * 2) - angle));
  assert.ok(widestGap < Math.PI / 6, 'no side of the horizon is empty');

  const heights = towers.map((tower) => tower.boxes[0].height);
  const widths = towers.map((tower) => tower.boxes[0].width);
  assert.ok(Math.max(...heights) > 3 * Math.min(...heights));
  assert.ok(Math.max(...widths) > 2 * Math.min(...widths));

  for (const tower of towers) {
    const [body, ...upper] = tower.boxes;
    assert.ok(tower.distance >= skyline.near && tower.distance <= skyline.far);
    assert.ok(Math.abs(Math.hypot(body.x, body.z) - tower.distance) < 1e-6);
    assert.ok(body.base < 0, 'stands in the ground, never floats');
    let top = body.base + body.height;
    for (const box of upper) {
      assert.equal(box.base, top, 'a crown or mast sits on what is below it');
      assert.ok(box.width < body.width);
      top = box.base + box.height;
    }
    for (const spot of tower.windows) {
      assert.ok(spot.y > 0 && spot.y < body.base + body.height, 'a window is on the body');
      assert.ok(Math.hypot(spot.x, spot.z) < tower.distance, 'and on the side facing the city');
    }
    if (tower.beacon) {
      assert.ok(tower.beacon.y > top, 'the aircraft light is on the very top');
    }
  }
  const withWindows = towers.filter((tower) => tower.windows.length > 0).length;
  const withBeacons = towers.filter((tower) => tower.beacon).length;
  assert.ok(withWindows > 0 && withWindows < towers.length / 2, 'a few have windows');
  assert.ok(withBeacons > 0 && withBeacons < towers.length / 3, 'a few have a red light');
  assert.ok(towers.some((tower) => tower.boxes.length > 1), 'some have a crown or a mast');
});
