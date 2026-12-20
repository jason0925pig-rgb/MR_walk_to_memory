import * as THREE from "three";
import type { SparkXr } from "@sparkjsdev/spark";

export interface InputCallbacks {
  /** Right-hand double pinch (two independent pinches within 0.5 s): re-place and re-play the photo at the current view direction. */
  onRefreshPhoto: () => void;
  /** Left-hand double pinch: toggle MR passthrough <-> full immersion. */
  onToggleImmersion: () => void;
  /** Fist held for ~0.3 s (either hand): gust of wind. */
  onGust: () => void;
}

export interface ReachState {
  leftLocal: THREE.Vector3;
  leftAmount: number;
  rightLocal: THREE.Vector3;
  rightAmount: number;
}

export interface HandDebugInfo {
  /** handedness reported by the XRInputSource ("" = no source this frame). */
  srcHandedness: string;
  valid: boolean;
  pinchDist: number;
}

export interface HandDebugState {
  left: HandDebugInfo;
  right: HandDebugInfo;
  events: string[];
}

interface HandTrackerState {
  valid: boolean;
  hadValid: boolean;
  /** Time (s) since the hand's joints were last seen; used to ride out short tracking dropouts. */
  missingFor: number;
  pinching: boolean;
  /** Accumulated time fingers have stayed in "pinching" distance (debounce). */
  pinchHold: number;
  pinchCooldown: number;
  /** Time of the first pinch in a pending double-pinch, or -1 when none is pending. */
  pendingPinchAt: number;
  pinchPos: THREE.Vector3;
  palmPos: THREE.Vector3;
  isFist: boolean;
  fistDuration: number;
  fistCooldown: number;
  pinchDist: number;
}

function makeHandState(): HandTrackerState {
  return {
    valid: false,
    hadValid: false,
    missingFor: 0,
    pinching: false,
    pinchHold: 0,
    pinchCooldown: 0,
    pendingPinchAt: -1,
    pinchPos: new THREE.Vector3(),
    palmPos: new THREE.Vector3(),
    isFist: false,
    fistDuration: 0,
    fistCooldown: 0,
    pinchDist: 1
  };
}

const PINCH_START_DIST = 0.04;
const PINCH_END_DIST = 0.06;
const PINCH_HOLD_SEC = 0.03;
/** A single-hand double tap: two separate contacts whose starts are at most this far apart. */
const DOUBLE_PINCH_WINDOW_SEC = 0.65;
/** Two contact signals (joint pinch start vs. runtime select) closer than this are the same physical tap. */
const CONTACT_MERGE_SEC = 0.15;
/** After firing, ignore further contacts on that hand briefly (swallows an accidental 3rd tap). */
const PINCH_COOLDOWN_SEC = 0.25;
const FIST_TIP_DIST = 0.078;
const FIST_HOLD_SEC = 0.28;
const FIST_COOLDOWN_SEC = 2.0;
/** Hand-tracking dropouts shorter than this do not reset an in-progress pinch (stops 1 real pinch counting as 2). */
const TRACKING_GRACE_SEC = 0.2;

/** WebXR joint names we read directly from XRHand (avoids trusting SparkXr's handedness slot mapping). */
const JOINT_WEBXR_NAMES = {
  w: "wrist",
  t3: "thumb-tip",
  i4: "index-finger-tip",
  m0: "middle-finger-metacarpal",
  m4: "middle-finger-tip",
  r4: "ring-finger-tip",
  p4: "pinky-finger-tip"
} as const;
type JointKey = keyof typeof JOINT_WEBXR_NAMES;
const JOINT_KEYS = Object.keys(JOINT_WEBXR_NAMES) as JointKey[];
type JointMap = Partial<Record<JointKey, THREE.Vector3>>;

interface HandCandidate {
  source: XRInputSource;
  joints: JointMap;
}

/**
 * Hand-gesture controller for the single-photo MR experience. A lone pinch does nothing;
 * each hand's action requires a double pinch (two independent pinches within 0.5 s).
 *
 * Right hand double pinch -> refresh photo at the current gaze direction
 * Left hand double pinch  -> toggle MR passthrough / full immersion
 * Fist (either)           -> wind gust
 * Open palm reach         -> dissolve nearby splats (reach state is read by main.ts)
 *
 * Hands are read straight from XRSession.inputSources. When the runtime mislabels handedness
 * (e.g. reports "none" or the same side for both hands), the side is recovered from geometry:
 * with both hands visible the one further to the viewer's right is the right hand; with a single
 * "none" hand we fall back to its last known side, then to the side of the head it sits on.
 */
export class XrInteractionManager {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.Camera;
  private readonly cameraRig: THREE.Group;
  private readonly sparkXr: SparkXr;
  private readonly sceneRoot: THREE.Group;
  private readonly sceneLocalBox: THREE.Box3;
  private readonly callbacks: InputCallbacks;

  private readonly tempVecA = new THREE.Vector3();
  private readonly tempCamPos = new THREE.Vector3();
  private readonly tempCamRight = new THREE.Vector3();
  private readonly tempWorld = new THREE.Vector3();
  private readonly tempQuat = new THREE.Quaternion();
  private readonly leftHand = makeHandState();
  private readonly rightHand = makeHandState();
  private readonly controllers: THREE.XRTargetRaySpace[] = [];
  private readonly lastSide = new WeakMap<XRInputSource, "left" | "right">();
  private hookedSession: XRSession | null = null;

  readonly handDebug: HandDebugState = {
    left: { srcHandedness: "", valid: false, pinchDist: 1 },
    right: { srcHandedness: "", valid: false, pinchDist: 1 },
    events: []
  };

  readonly reach: ReachState = {
    leftLocal: new THREE.Vector3(),
    leftAmount: 0,
    rightLocal: new THREE.Vector3(),
    rightAmount: 0
  };

  constructor(params: {
    renderer: THREE.WebGLRenderer;
    camera: THREE.Camera;
    cameraRig: THREE.Group;
    sparkXr: SparkXr;
    sceneRoot: THREE.Group;
    sceneLocalBox: THREE.Box3;
    callbacks: InputCallbacks;
  }) {
    this.renderer = params.renderer;
    this.camera = params.camera;
    this.cameraRig = params.cameraRig;
    this.sparkXr = params.sparkXr;
    this.sceneRoot = params.sceneRoot;
    this.sceneLocalBox = params.sceneLocalBox;
    this.callbacks = params.callbacks;

    // Controller fallback (hands are the primary input), double-click like the hands:
    // trigger twice = refresh photo, squeeze twice = toggle immersion.
    // Events that originate from a hand inputSource are ignored here: PICO may synthesize
    // select events from a hand pinch, and those must not be treated as controller input.
    const ctrlLastSelect = [-10, -10];
    const ctrlLastSqueeze = [-10, -10];
    const isDouble = (last: number[], idx: number): boolean => {
      const now = performance.now() / 1000;
      const double = now - last[idx] <= DOUBLE_PINCH_WINDOW_SEC;
      last[idx] = double ? -10 : now;
      return double;
    };
    for (let i = 0; i < 2; i++) {
      const ctrl = this.renderer.xr.getController(i);
      ctrl.addEventListener("selectstart", (ev) => {
        const source = (ev as unknown as { data?: XRInputSource }).data;
        if (source?.hand) return;
        if (isDouble(ctrlLastSelect, i)) this.callbacks.onRefreshPhoto();
      });
      ctrl.addEventListener("squeezestart", (ev) => {
        const source = (ev as unknown as { data?: XRInputSource }).data;
        if (source?.hand) return;
        if (isDouble(ctrlLastSqueeze, i)) this.callbacks.onToggleImmersion();
      });
      this.cameraRig.add(ctrl);
      this.controllers.push(ctrl);
    }
  }

  private logEvent(msg: string): void {
    const ev = `${(performance.now() / 1000).toFixed(2)} ${msg}`;
    this.handDebug.events.push(ev);
    if (this.handDebug.events.length > 40) this.handDebug.events.shift();
  }

  /**
   * One "tap" (contact) on a hand. Either signal can produce it:
   * - "joint": our own thumb-tip/index-tip distance detector (works on any WebXR runtime)
   * - "select": the runtime's own hand-pinch select event (PICO fires one per pinch; it also catches
   *   quick double taps where the fingers barely separate between contacts, which a pure distance
   *   hysteresis misses).
   * The two signals of the same physical tap merge; two taps within DOUBLE_PINCH_WINDOW_SEC fire.
   */
  private registerContact(handName: "left" | "right", source: "joint" | "select", pinchDist?: number): void {
    const state = handName === "left" ? this.leftHand : this.rightHand;
    const now = performance.now() / 1000;
    if (state.pinchCooldown > 0) {
      this.logEvent(`${handName} ${source} ignored (cooldown ${state.pinchCooldown.toFixed(2)})`);
      return;
    }
    if (state.pendingPinchAt >= 0) {
      const gap = now - state.pendingPinchAt;
      if (gap < CONTACT_MERGE_SEC) return; // same physical tap reported by both signals
      if (gap <= DOUBLE_PINCH_WINDOW_SEC) {
        state.pendingPinchAt = -1;
        state.pinchCooldown = PINCH_COOLDOWN_SEC;
        if (handName === "right") {
          this.logEvent(`RIGHT fire refresh (${source}, gap=${gap.toFixed(2)})`);
          this.callbacks.onRefreshPhoto();
        } else {
          this.logEvent(`LEFT fire immersion (${source}, gap=${gap.toFixed(2)})`);
          this.callbacks.onToggleImmersion();
        }
        return;
      }
    }
    state.pendingPinchAt = now;
    const d = pinchDist !== undefined ? ` pinch=${pinchDist.toFixed(3)}` : "";
    this.logEvent(`${handName} contact (${source}${d})`);
  }

  /** Runtime-synthesized hand pinch (selectstart) on the XR session; controllers are excluded. */
  private readonly onSessionSelectStart = (ev: Event): void => {
    const src = (ev as unknown as { inputSource?: XRInputSource }).inputSource;
    if (!src?.hand) return;
    const h = src.handedness;
    const side: "left" | "right" | null =
      this.lastSide.get(src) ?? (h === "left" || h === "right" ? h : null);
    if (!side) return;
    const state = side === "left" ? this.leftHand : this.rightHand;
    if (state.isFist) {
      // A closing fist can read as a pinch; that gesture belongs to the wind gust, not to taps.
      this.logEvent(`${side} select ignored (fist)`);
      return;
    }
    this.registerContact(side, "select");
  };

  /** Lateral coordinate (m) of a wrist along the camera's horizontal right axis; + = user's right. */
  private lateralOf(joints: JointMap): number | null {
    const anchor = joints.w ?? joints.m0;
    if (!anchor) return null;
    this.camera.updateWorldMatrix(true, false);
    this.camera.getWorldPosition(this.tempCamPos);
    this.camera.getWorldQuaternion(this.tempQuat);
    this.tempCamRight.set(1, 0, 0).applyQuaternion(this.tempQuat);
    this.tempCamRight.y = 0;
    if (this.tempCamRight.lengthSq() < 1e-4) return null;
    this.tempCamRight.normalize();
    this.tempWorld.copy(anchor);
    this.cameraRig.localToWorld(this.tempWorld);
    return this.tempWorld.sub(this.tempCamPos).dot(this.tempCamRight);
  }

  private readHands(xrFrame: XRFrame): HandCandidate[] {
    const session = this.renderer.xr.getSession();
    const referenceSpace = this.renderer.xr.getReferenceSpace();
    if (!session || !referenceSpace || typeof xrFrame.getJointPose !== "function") return [];
    const candidates: HandCandidate[] = [];
    for (const source of session.inputSources) {
      const hand = source.hand;
      if (!hand) continue;
      const joints: JointMap = {};
      for (const key of JOINT_KEYS) {
        const jointSpace = hand.get(JOINT_WEBXR_NAMES[key]);
        if (!jointSpace) continue;
        const pose = xrFrame.getJointPose(jointSpace, referenceSpace);
        if (!pose) continue;
        const p = pose.transform.position;
        joints[key] = new THREE.Vector3(p.x, p.y, p.z);
      }
      candidates.push({ source, joints });
    }
    return candidates;
  }

  private assignSides(candidates: HandCandidate[]): { left?: HandCandidate; right?: HandCandidate } {
    const valid = candidates.filter((c) => c.joints.t3 && c.joints.i4 && c.joints.m0 && c.joints.w);
    if (valid.length === 0) return {};

    if (valid.length === 1) {
      const c = valid[0];
      let side: "left" | "right" | null =
        c.source.handedness === "left" || c.source.handedness === "right" ? c.source.handedness : null;
      if (!side) side = this.lastSide.get(c.source) ?? null;
      if (!side) {
        const lat = this.lateralOf(c.joints);
        if (lat !== null) side = lat >= 0 ? "right" : "left";
      }
      if (!side) return {};
      if (this.lastSide.get(c.source) !== side) {
        this.logEvent(`side ${side} (src='${c.source.handedness}')`);
        this.lastSide.set(c.source, side);
      }
      return side === "left" ? { left: c } : { right: c };
    }

    const a = valid[0];
    const b = valid[1];
    const ha = a.source.handedness;
    const hb = b.source.handedness;
    if (ha === "left" && hb === "right") {
      this.lastSide.set(a.source, "left");
      this.lastSide.set(b.source, "right");
      return { left: a, right: b };
    }
    if (ha === "right" && hb === "left") {
      this.lastSide.set(a.source, "right");
      this.lastSide.set(b.source, "left");
      return { left: b, right: a };
    }

    // Handedness missing or duplicated: the hand further along camera-right is the right hand.
    const la = this.lateralOf(a.joints);
    const lb = this.lateralOf(b.joints);
    if (la !== null && lb !== null && Math.abs(la - lb) > 0.03) {
      const left = la < lb ? a : b;
      const right = la < lb ? b : a;
      if (this.lastSide.get(left.source) !== "left" || this.lastSide.get(right.source) !== "right") {
        this.logEvent(`side by geometry: src='${ha}'/'${hb}' lat=${la.toFixed(2)}/${lb.toFixed(2)}`);
      }
      this.lastSide.set(left.source, "left");
      this.lastSide.set(right.source, "right");
      return { left, right };
    }

    // Last resort: last known side, else each source's own handedness.
    const res: { left?: HandCandidate; right?: HandCandidate } = {};
    for (const c of [a, b]) {
      let side: "left" | "right" | null =
        c.source.handedness === "left" || c.source.handedness === "right" ? c.source.handedness : null;
      if (!side) side = this.lastSide.get(c.source) ?? null;
      if (side === "left" && !res.left) res.left = c;
      else if (side === "right" && !res.right) res.right = c;
    }
    return res;
  }

  private updateHandState(
    state: HandTrackerState,
    joints: JointMap | undefined,
    handName: "left" | "right",
    dt: number
  ): void {
    if (state.pinchCooldown > 0) {
      state.pinchCooldown = Math.max(0, state.pinchCooldown - dt);
    }
    if (state.fistCooldown > 0) {
      state.fistCooldown = Math.max(0, state.fistCooldown - dt);
    }
    if (!joints?.t3 || !joints?.i4 || !joints?.m0 || !joints?.w) {
      state.valid = false;
      state.missingFor += dt;
      if (state.missingFor > TRACKING_GRACE_SEC) {
        // Long dropout: reset the gesture detector (short dropouts keep the in-progress pinch alive).
        state.hadValid = false;
        state.pinching = false;
        state.pinchHold = 0;
        state.isFist = false;
        state.fistDuration = 0;
      }
      return;
    }

    state.valid = true;
    state.missingFor = 0;
    // Joint poses from getJointPose are in reference space; convert to world space.
    // Light smoothing reduces hand-tracking jitter.
    this.tempVecA
      .addVectors(joints.t3, joints.i4)
      .multiplyScalar(0.5);
    this.cameraRig.localToWorld(this.tempVecA);
    if (!state.hadValid) {
      state.pinchPos.copy(this.tempVecA);
      state.hadValid = true;
    } else {
      state.pinchPos.lerp(this.tempVecA, 1 - Math.exp(-32 * dt));
    }

    state.palmPos.copy(joints.m0);
    this.cameraRig.localToWorld(state.palmPos);

    const pinchDist = joints.t3.distanceTo(joints.i4);
    state.pinchDist = pinchDist;
    if (!state.pinching) {
      // Hysteresis + short hold time: must stay pinched for ~30 ms to fire (kills jitter false-triggers).
      if (pinchDist < PINCH_START_DIST) {
        state.pinchHold += dt;
        if (state.pinchHold >= PINCH_HOLD_SEC) {
          state.pinching = true;
          state.pinchHold = 0;
          this.registerContact(handName, "joint", pinchDist);
        }
      } else {
        state.pinchHold = 0;
      }
    } else if (pinchDist > PINCH_END_DIST) {
      state.pinching = false;
    }

    // Fist detection (all 4 fingertips curled close to palm center, and not pinching)
    const tipIds = ["i4", "m4", "r4", "p4"] as const;
    let avgTipDist = 0;
    let tipCount = 0;
    for (const id of tipIds) {
      const tip = joints[id];
      if (tip) {
        avgTipDist += tip.distanceTo(joints.m0);
        tipCount++;
      }
    }
    const isFist = !state.pinching && tipCount === 4 && avgTipDist / 4 < FIST_TIP_DIST;
    state.isFist = isFist;
    if (isFist) {
      state.fistDuration += dt;
      if (state.fistDuration >= FIST_HOLD_SEC && state.fistCooldown <= 0) {
        state.fistCooldown = FIST_COOLDOWN_SEC;
        this.callbacks.onGust();
      }
    } else {
      state.fistDuration = 0;
    }
  }

  private updateReachDissolve(dt: number): void {
    const updateHandReach = (
      hand: HandTrackerState,
      ctrlIdx: number,
      targetLocal: THREE.Vector3,
      currentAmt: number
    ): number => {
      let worldPoint: THREE.Vector3 | null = null;
      let canDissolve = false;

      if (hand.valid && !hand.pinching && !hand.isFist) {
        worldPoint = hand.palmPos;
        canDissolve = true;
      } else if (!hand.valid && this.renderer.xr.isPresenting) {
        // Controller tip fallback when hand tracking isn't active
        const ctrl = this.controllers[ctrlIdx];
        const p = new THREE.Vector3().setFromMatrixPosition(ctrl.matrixWorld);
        if (p.lengthSq() > 0.0001) {
          worldPoint = p;
          canDissolve = true;
        }
      }

      let targetAmt = 0;
      if (canDissolve && worldPoint) {
        targetLocal.copy(worldPoint);
        this.sceneRoot.worldToLocal(targetLocal);
        const distToScene = this.sceneLocalBox.distanceToPoint(targetLocal);
        if (distToScene < 0.35) {
          targetAmt = 1;
        }
      }

      const speed = targetAmt > currentAmt ? 4.5 : 3.2;
      return THREE.MathUtils.lerp(currentAmt, targetAmt, 1 - Math.exp(-speed * dt));
    };

    this.reach.leftAmount = updateHandReach(this.leftHand, 0, this.reach.leftLocal, this.reach.leftAmount);
    this.reach.rightAmount = updateHandReach(this.rightHand, 1, this.reach.rightLocal, this.reach.rightAmount);
  }

  update(dt: number, _nowSec: number, xrFrame?: XRFrame): void {
    // Hook the active XR session once so runtime hand-pinch select events feed registerContact().
    const activeSession = this.renderer.xr.getSession();
    if (activeSession && activeSession !== this.hookedSession) {
      this.hookedSession = activeSession;
      activeSession.addEventListener("selectstart", this.onSessionSelectStart as unknown as EventListener);
    }

    let leftJoints: JointMap | undefined;
    let rightJoints: JointMap | undefined;
    let leftHandedness = "";
    let rightHandedness = "";

    if (xrFrame) {
      const { left, right } = this.assignSides(this.readHands(xrFrame));
      leftJoints = left?.joints;
      rightJoints = right?.joints;
      leftHandedness = left ? left.source.handedness : "";
      rightHandedness = right ? right.source.handedness : "";
    }

    this.updateHandState(this.leftHand, leftJoints, "left", dt);
    this.updateHandState(this.rightHand, rightJoints, "right", dt);

    this.handDebug.left.srcHandedness = leftJoints ? leftHandedness : "";
    this.handDebug.left.valid = this.leftHand.valid;
    this.handDebug.left.pinchDist = this.leftHand.valid ? +this.leftHand.pinchDist.toFixed(3) : 1;
    this.handDebug.right.srcHandedness = rightJoints ? rightHandedness : "";
    this.handDebug.right.valid = this.rightHand.valid;
    this.handDebug.right.pinchDist = this.rightHand.valid ? +this.rightHand.pinchDist.toFixed(3) : 1;

    if (this.renderer.xr.isPresenting) {
      // Smooth controller thumbstick locomotion when controllers are active (no-op for hands)
      this.sparkXr.updateControllers(this.camera);
    }

    this.updateReachDissolve(dt);
  }
}