import { HalfFloatType, PerspectiveCamera, Raycaster, Scene, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { type CityData, STATUS_LABELS } from '../city-data.ts';
import { type CameraView, type CityPlan, facadeView, homeView, layoutCity3d } from '../city-layout.ts';
import { addAtmosphere, type Atmosphere, MOON_DIRECTION } from './atmosphere.ts';
import { CityBlocks } from './buildings.ts';
import { baseName, byId, element, prefersReducedMotion } from './dom.ts';
import { CameraFlight } from './flight.ts';
import { showInfoCard } from './info-card.ts';
import type { ReplayView } from './replay.ts';

const FLIGHT_MS = 1000;
const INTRO_MS = 3600;
/** How fast the opening flight finishes when someone reaches for the camera. */
const HURRY_MS = 450;
/** A press that moves less than this, in pixels, is a click, not a drag. */
const CLICK_SLOP = 6;
/** Frames are counted from 0.4 s to 1.6 s after the first; below MIN_FPS the bloom goes off for good. */
const FPS_WARMUP_MS = 400;
const FPS_UNTIL_MS = 1600;
const MIN_FPS = 45;
/** Bloom at the opening view; it fades as the camera comes closer, so a facade full of windows never blurs. */
const BLOOM_STRENGTH = 0.5;

export interface City3d extends ReplayView {
  /** Escape: closes the card and flies back to the whole city. */
  escape(): void;
  /** While something covers the whole city, it is not drawn. */
  setCovered(covered: boolean): void;
  /** Calls `then` once the opening flight has landed (at once when it has, or when motion is reduced). */
  whenSettled(then: () => void): void;
}

type Hit = { kind: 'window'; file: number; building: number } | { kind: 'building'; building: number };

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function distanceOf(view: CameraView): number {
  return Math.hypot(view.position.x - view.target.x, view.position.y - view.target.y, view.position.z - view.target.z);
}

/** Where the opening flight starts: further back and lower than the opening view, looking up at the moon. */
function introStart(home: CameraView): CameraView {
  const { position, target } = home;
  const start = new Vector3(target.x + (position.x - target.x) * 1.3, position.y * 0.6, target.z + (position.z - target.z) * 1.3);
  const look = start.clone().addScaledVector(MOON_DIRECTION, 200);
  return { position: { x: start.x, y: start.y, z: start.z }, target: { x: look.x, y: look.y, z: look.z } };
}

/** The 3D night city: one building per letter of a district, one window per file. */
class NightCity implements City3d {
  private readonly reducedMotion = prefersReducedMotion();
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(45, 1, 0.8, 6000);
  private readonly controls: OrbitControls;
  private readonly plan: CityPlan;
  private home: CameraView;
  private readonly blocks: CityBlocks;
  private readonly atmosphere: Atmosphere;
  private readonly flight: CameraFlight;
  private readonly composer: EffectComposer;
  private readonly bloom = new UnrealBloomPass(new Vector2(1, 1), BLOOM_STRENGTH, 0.45, 0.26);
  private readonly viewDistance: number;
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private readonly pointer = { x: 0, y: 0, inside: false, dirty: false };
  private readonly label: HTMLElement;
  private readonly card: HTMLElement;
  private readonly back: HTMLButtonElement;
  private press: { x: number; y: number; dragged: boolean } | undefined;
  private bloomOn = true;
  private frame = 0;
  private lastFrame = 0;
  private fps = { first: 0, frames: 0, done: false };
  private introFlying = false;
  private interacted = false;
  private replaying = false;
  private replayOrbit = false;
  private focused = -1;
  private selected = -1;
  private covered = false;
  private settled: (() => void)[] = [];

  constructor(
    private readonly stage: HTMLElement,
    private readonly data: CityData,
  ) {
    this.renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1));
    const canvas = this.renderer.domElement;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${data.headline} A city at night where every window is a file.`);
    stage.prepend(canvas);
    this.label = byId('hover-label') ?? stage.appendChild(element('div', 'hover-label'));
    this.card = byId('info-card') ?? stage.appendChild(element('aside', 'info-card glass'));
    this.back = byId<HTMLButtonElement>('back') ?? stage.appendChild(element('button', 'pill-button', 'Back to city'));
    this.back.addEventListener('click', () => this.backToCity());
    // Before the controls, so a press can end the opening flight before the controls look at it.
    this.listen(canvas);

    this.plan = layoutCity3d(data.districts, data.files);
    this.home = homeView(this.plan, stage.clientWidth / Math.max(1, stage.clientHeight));
    const viewDistance = distanceOf(this.home);
    this.viewDistance = viewDistance;
    const farthest = Math.max(70, viewDistance * 1.6);
    this.atmosphere = addAtmosphere(this.scene, this.plan, { viewDistance, farthest, pixelRatio: this.renderer.getPixelRatio(), districts: data.districts });
    this.blocks = new CityBlocks(this.plan, data);
    this.scene.add(this.blocks.group);

    this.controls = this.makeControls(canvas, farthest);
    this.flight = new CameraFlight(this.camera, this.controls);
    this.composer = this.makeComposer();
    this.open();
    new ResizeObserver(() => this.resize()).observe(stage);
    this.resize();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stop();
      } else {
        this.start();
      }
    });
    this.start();
  }

  private makeControls(canvas: HTMLCanvasElement, farthest: number): OrbitControls {
    const controls = new OrbitControls(this.camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.075;
    controls.rotateSpeed = 0.6;
    controls.zoomSpeed = 0.9;
    controls.panSpeed = 0.8;
    controls.screenSpacePanning = false;
    controls.zoomToCursor = true;
    controls.minDistance = 4;
    controls.maxDistance = farthest;
    controls.minPolarAngle = 0.12;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.autoRotateSpeed = 0.45;
    controls.addEventListener('start', () => this.takeOver());
    controls.addEventListener('change', () => this.keepInBounds());
    return controls;
  }

  private makeComposer(): EffectComposer {
    const target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples: 4 });
    const composer = new EffectComposer(this.renderer, target);
    composer.addPass(new RenderPass(this.scene, this.camera));
    composer.addPass(this.bloom);
    composer.addPass(new OutputPass());
    return composer;
  }

  /** The opening: from the moon down to the whole city, then a gentle orbit until someone touches it. */
  private open(): void {
    if (this.reducedMotion) {
      this.flight.fly(this.home, 0);
      return;
    }
    const start = introStart(this.home);
    this.camera.position.set(start.position.x, start.position.y, start.position.z);
    this.camera.lookAt(start.target.x, start.target.y, start.target.z);
    this.introFlying = true;
    this.flight.fly(this.home, INTRO_MS, () => this.introLanded(), start);
  }

  private introLanded(): void {
    this.introFlying = false;
    this.updateOrbit();
    this.flushSettled();
  }

  private flushSettled(): void {
    const waiting = this.settled;
    this.settled = [];
    for (const then of waiting) {
      then();
    }
  }

  whenSettled(then: () => void): void {
    if (this.introFlying) {
      this.settled.push(then);
    } else {
      then();
    }
  }

  private listen(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointerdown', (event) => {
      this.press = { x: event.clientX, y: event.clientY, dragged: false };
      this.endIntro();
    });
    canvas.addEventListener('wheel', () => this.endIntro(), { passive: true });
    canvas.addEventListener('pointermove', (event) => {
      Object.assign(this.pointer, { x: event.clientX, y: event.clientY, inside: true, dirty: true });
      if (this.press && Math.hypot(event.clientX - this.press.x, event.clientY - this.press.y) > CLICK_SLOP) {
        this.press.dragged = true;
      }
    });
    canvas.addEventListener('pointerup', (event) => {
      const press = this.press;
      this.press = undefined;
      if (press && !press.dragged && event.button === 0) {
        this.click(event.clientX, event.clientY);
      }
    });
    canvas.addEventListener('pointercancel', () => {
      this.press = undefined;
    });
    canvas.addEventListener('pointerleave', () => {
      this.pointer.inside = false;
      this.pointer.dirty = true;
    });
  }

  /** Someone reached for the camera during the opening: finish it quickly rather than cut it. */
  private endIntro(): void {
    if (this.introFlying && this.flight.flying) {
      this.interacted = true;
      this.flight.fly(this.home, HURRY_MS, () => this.introLanded(), this.flight.current());
    }
  }

  /** Someone grabbed the camera: no more orbiting by itself. */
  private takeOver(): void {
    this.interacted = true;
    this.replayOrbit = false;
    this.updateOrbit();
  }

  private updateOrbit(): void {
    const establishing = !this.interacted && !this.introFlying;
    this.controls.autoRotate = !this.reducedMotion && this.focused < 0 && (establishing || (this.replaying && this.replayOrbit));
  }

  /** Keeps the target over the city and the camera above the ground, moving both together so nothing jumps. */
  private keepInBounds(): void {
    if (this.flight.flying) {
      return;
    }
    const { minX, maxX, minZ, maxZ } = this.plan.bounds;
    const target = this.controls.target;
    const shift = new Vector3(clamp(target.x, minX - 12, maxX + 12), clamp(target.y, 0, 14), clamp(target.z, minZ - 12, maxZ + 24)).sub(target);
    if (shift.lengthSq() > 0) {
      target.add(shift);
      this.camera.position.add(shift);
    }
    this.camera.position.y = Math.max(0.6, this.camera.position.y);
    this.pointer.dirty = true;
  }

  private pick(clientX: number, clientY: number): Hit | undefined {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const [first] = this.raycaster.intersectObjects([this.blocks.windows, this.blocks.bodies], false);
    if (first?.instanceId === undefined) {
      return undefined;
    }
    if (first.object === this.blocks.windows) {
      const file = this.blocks.fileAt(first.instanceId);
      return file < 0 ? undefined : { kind: 'window', file, building: this.blocks.buildingOf(file) };
    }
    return { kind: 'building', building: first.instanceId };
  }

  private updateHover(): void {
    this.pointer.dirty = false;
    const usable = this.pointer.inside && !this.flight.flying && !this.press?.dragged;
    const hit = usable ? this.pick(this.pointer.x, this.pointer.y) : undefined;
    this.blocks.hover(hit?.kind === 'window' ? hit.file : -1);
    this.blocks.outlineBuilding(hit ? hit.building : -1);
    this.stage.classList.toggle('pointing', hit !== undefined);
    this.label.hidden = hit === undefined;
    if (hit) {
      this.label.replaceChildren(...this.labelText(hit));
      const rect = this.stage.getBoundingClientRect();
      this.label.style.transform = `translate(${this.pointer.x - rect.left}px, ${this.pointer.y - rect.top}px) translate(-50%, calc(-100% - 14px))`;
    }
  }

  private labelText(hit: Hit): (string | HTMLElement)[] {
    if (hit.kind === 'window') {
      return [baseName(this.data.files[hit.file].path), element('small', undefined, STATUS_LABELS[this.blocks.statusOf(hit.file)])];
    }
    const building = this.plan.buildings[hit.building];
    const part = building.parts > 1 ? ` (${building.part} of ${building.parts})` : '';
    const district = this.data.districts[building.district]?.name ?? '';
    const files = `${building.files.length} ${building.files.length === 1 ? 'file' : 'files'}`;
    return [`Building ${building.letter}${part}`, element('small', undefined, `${district} \u00b7 ${files}`)];
  }

  private click(clientX: number, clientY: number): void {
    const hit = this.pick(clientX, clientY);
    if (!hit) {
      return;
    }
    this.takeOver();
    if (hit.kind === 'window') {
      this.select(hit.file);
    }
    if (hit.building !== this.focused) {
      this.focus(hit.building);
    }
  }

  private focus(building: number): void {
    this.focused = building;
    this.introFlying = false;
    this.flushSettled();
    this.back.hidden = false;
    this.updateOrbit();
    this.flyTo(facadeView(this.plan.buildings[building]));
  }

  private select(file: number): void {
    this.selected = file;
    this.blocks.select(file);
    showInfoCard(this.card, this.data, file, this.blocks.statusOf(file), () => this.closeCard());
  }

  private closeCard(): void {
    this.selected = -1;
    this.blocks.select(-1);
    this.card.hidden = true;
    this.card.replaceChildren();
  }

  private backToCity(): void {
    this.closeCard();
    this.focused = -1;
    this.back.hidden = true;
    this.flyTo(this.home, () => this.updateOrbit());
  }

  /** Eased, about a second; a jump when motion is reduced. A flight already under way is taken over where it is. */
  private flyTo(view: CameraView, done?: () => void): void {
    const from = this.flight.flying ? this.flight.current() : undefined;
    this.flight.fly(view, this.reducedMotion ? 0 : FLIGHT_MS, done, from);
  }

  escape(): void {
    if (this.focused >= 0 || this.selected >= 0) {
      this.backToCity();
    }
  }

  show(t: number, final: boolean): number {
    return this.blocks.show(t, final);
  }

  playing(on: boolean): void {
    this.replaying = on;
    this.replayOrbit = on;
    this.updateOrbit();
  }

  /** The sky follows the replay from night to first light; null brings back the page's own night. */
  dawn(share: number | null): void {
    this.atmosphere.setSky(share ?? 0);
  }

  /** A power cut: every window, lamp and far light at `level`. */
  power(level: number): void {
    this.blocks.setPower(level);
    this.atmosphere.setPower(level);
  }

  private resize(): void {
    const width = Math.max(1, this.stage.clientWidth);
    const height = Math.max(1, this.stage.clientHeight);
    this.renderer.setSize(width, height, false);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.home = homeView(this.plan, width / height);
    this.controls.maxDistance = Math.max(this.controls.maxDistance, distanceOf(this.home) * 1.3);
  }

  /** Watches the first second and a half: a GPU that cannot keep up loses the bloom. */
  private measure(now: number): void {
    if (this.fps.done) {
      return;
    }
    if (this.fps.first === 0) {
      this.fps.first = now;
      return;
    }
    const elapsed = now - this.fps.first;
    if (elapsed < FPS_WARMUP_MS) {
      return;
    }
    this.fps.frames += 1;
    if (elapsed >= FPS_UNTIL_MS) {
      this.fps.done = true;
      this.bloomOn = this.fps.frames / ((elapsed - FPS_WARMUP_MS) / 1000) >= MIN_FPS;
    }
  }

  private readonly tick = (now: number): void => {
    this.frame = requestAnimationFrame(this.tick);
    const delta = this.lastFrame === 0 ? 0 : Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    this.flight.update(now);
    if (!this.flight.flying) {
      this.controls.update(delta);
    }
    if (this.pointer.dirty) {
      this.updateHover();
    }
    this.blocks.animate(now / 1000, this.reducedMotion);
    this.atmosphere.update(this.reducedMotion ? 0 : now / 1000);
    this.measure(now);
    if (this.bloomOn) {
      const closeness = this.camera.position.distanceTo(this.controls.target) / this.viewDistance;
      this.bloom.strength = BLOOM_STRENGTH * clamp(closeness, 0.15, 1);
      this.composer.render(delta);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  };

  setCovered(covered: boolean): void {
    this.covered = covered;
    if (covered) {
      this.stop();
    } else {
      this.start();
    }
  }

  private start(): void {
    if (this.frame === 0 && !this.covered && !document.hidden) {
      this.lastFrame = 0;
      if (!this.fps.done) {
        this.fps = { first: 0, frames: 0, done: false };
      }
      this.frame = requestAnimationFrame(this.tick);
    }
  }

  /** Stops drawing while the tab is hidden or the city is covered. */
  private stop(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }
}

/** Builds the 3D city on the stage; throws when WebGL cannot start, so the page can fall back to the map. */
export function startCity3d(stage: HTMLElement, data: CityData): City3d {
  return new NightCity(stage, data);
}
