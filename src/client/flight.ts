import { type PerspectiveCamera, Vector3 } from 'three';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { CameraView } from '../city-layout.ts';

/** Slow out, fast through the middle, slow in. */
export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
}

/**
 * Flies the camera and the orbit target together to a new view, along a gentle arc so the camera rises over the
 * rows in between. The controls are off while it flies, and any leftover momentum is dropped at both ends.
 */
export class CameraFlight {
  private readonly fromPosition = new Vector3();
  private readonly fromTarget = new Vector3();
  private readonly toPosition = new Vector3();
  private readonly toTarget = new Vector3();
  private startedAt = 0;
  private duration = 0;
  private lift = 0;
  private done: (() => void) | undefined;
  flying = false;

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly controls: OrbitControls,
  ) {}

  /**
   * Starts a flight; a duration of 0 jumps straight there, and `done` runs on landing. A flight starts where the
   * camera is, or at `from`, which may look anywhere (up at the moon, say), as the controls never see it.
   */
  fly(view: CameraView, durationMs: number, done?: () => void, from?: CameraView): void {
    if (from) {
      this.fromPosition.set(from.position.x, from.position.y, from.position.z);
      this.fromTarget.set(from.target.x, from.target.y, from.target.z);
    } else {
      this.settle();
      this.fromPosition.copy(this.camera.position);
      this.fromTarget.copy(this.controls.target);
    }
    this.toPosition.set(view.position.x, view.position.y, view.position.z);
    this.toTarget.set(view.target.x, view.target.y, view.target.z);
    this.done = done;
    if (durationMs <= 0) {
      this.land();
      return;
    }
    this.lift = Math.min(16, this.fromPosition.distanceTo(this.toPosition) * 0.16);
    this.startedAt = performance.now();
    this.duration = durationMs;
    this.flying = true;
    this.controls.enabled = false;
  }

  /** Where the camera is looking from and at right now, mid-flight or not. */
  current(): CameraView {
    const { position } = this.camera;
    const { target } = this.controls;
    return { position: { x: position.x, y: position.y, z: position.z }, target: { x: target.x, y: target.y, z: target.z } };
  }

  update(now: number): void {
    if (!this.flying) {
      return;
    }
    const share = Math.min(1, (now - this.startedAt) / this.duration);
    const eased = easeInOutCubic(share);
    this.camera.position.lerpVectors(this.fromPosition, this.toPosition, eased);
    this.camera.position.y += Math.sin(Math.PI * eased) * this.lift;
    this.controls.target.lerpVectors(this.fromTarget, this.toTarget, eased);
    this.camera.lookAt(this.controls.target);
    if (share >= 1) {
      this.land();
    }
  }

  private land(): void {
    this.camera.position.copy(this.toPosition);
    this.controls.target.copy(this.toTarget);
    this.flying = false;
    this.controls.enabled = true;
    this.settle();
    const done = this.done;
    this.done = undefined;
    done?.();
  }

  /** Applies the controls once without damping, which drops any momentum left from the last drag. */
  private settle(): void {
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
  }
}
