import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { SparkRenderer, SparkXr, SplatMesh } from "@sparkjsdev/spark";
import { loadPhotoManifest } from "./manifest";
import { MemoryEffectController } from "./splatEffects";
import type { PhotoManifestItem, QualityTier, SceneSidecar } from "./types";
import { XrInteractionManager } from "./xrInput";

/** The single photo shown in this minimal build. */
const SCENE_ID = "Red_car";
/** Fixed to the 50 万 high quality tier. */
const QUALITY: QualityTier = "high";
/**
 * How far (m, in original scene units) the eyes stand inside the photo: the refreshed scene is
 * placed so that the eye sits this deep in front of the scene origin (the original camera spot).
 * This is what controls the perceived angular size, and 4.28 m (the depth of Red_car's closest
 * splat) gave a size the user liked — keep it when only the distance should change.
 */
const WALK_IN_DEPTH = 4.28;
/**
 * Uniform scale of the whole diorama (1 = original 1:1 size, >1 = bigger, <1 = smaller).
 * Physical distances from the eye are proportional to it: with 1.15 the closest splat sits at
 * 0.75-equivalent 0.976 m × (1.15 / 0.75) ≈ 1.50 m from the eyes, while the angular framing
 * (set by WALK_IN_DEPTH) stays exactly the same as before.
 */
const SCENE_SCALE = 1.15;
/**
 * Where the scene origin is placed relative to the eyes (negative = behind the eyes, i.e. you
 * stand inside the scene). Scaling happens around the scene origin, so to keep the effective
 * viewpoint at WALK_IN_DEPTH inside the unscaled scene this is -WALK_IN_DEPTH * SCENE_SCALE:
 * scaling up alone would push the content away again.
 */
const REFRESH_DISTANCE = -WALK_IN_DEPTH * SCENE_SCALE;
/** Loop music started by the first right-hand double pinch. */
const MUSIC_URL = "/audio/TimeMachine.mp3";

async function bootstrap(): Promise<void> {
  // Force Three.js WebXRManager onto XRWebGLLayer instead of XRProjectionLayer
  // (Chromium 125 / PICO Browser exposes createProjectionLayer with incomplete FBO attachment sizes,
  // and SparkRenderer queries session.renderState.baseLayer).
  let forcedWebGlLayer = false;
  try {
    if (
      typeof XRWebGLBinding !== "undefined" &&
      "createProjectionLayer" in XRWebGLBinding.prototype
    ) {
      delete (XRWebGLBinding.prototype as unknown as Record<string, unknown>)
        .createProjectionLayer;
      forcedWebGlLayer = true;
    }
  } catch {
    // Non-configurable in strict environments; continue gracefully.
  }

  const debugState: {
    forcedWebGlLayer: boolean;
    xrSupported: boolean | null;
    xrMode: string;
    isPresenting: boolean;
    framesInXr: number;
    hasBaseLayer: boolean;
    baseLayerSize: [number, number] | null;
    activePhoto: string;
    splatCount: number;
    musicStarted: boolean;
    musicPlaying: boolean;
    musicSrc: string;
    /** live hand-gesture diagnostics (see XrInteractionManager.handDebug) */
    hand: unknown;
    /** splat depth measurement relative to the eye when placed with the current placement constants */
    measure: unknown;
    /** smoothed frame rate of the render loop */
    fps: number;
    lastErrors: string[];
  } = {
    forcedWebGlLayer,
    xrSupported: null,
    xrMode: "initializing",
    isPresenting: false,
    framesInXr: 0,
    hasBaseLayer: false,
    baseLayerSize: null,
    activePhoto: "",
    splatCount: 0,
    musicStarted: false,
    musicPlaying: false,
    musicSrc: "",
    hand: null,
    measure: null,
    fps: 0,
    lastErrors: []
  };
  (window as unknown as { __wimDebug?: typeof debugState }).__wimDebug = debugState;
  window.addEventListener("error", (ev) => {
    debugState.lastErrors.push(`error: ${ev.message}`);
    if (debugState.lastErrors.length > 20) debugState.lastErrors.shift();
  });
  window.addEventListener("unhandledrejection", (ev) => {
    debugState.lastErrors.push(`rejection: ${String(ev.reason)}`);
    if (debugState.lastErrors.length > 20) debugState.lastErrors.shift();
  });

  // Offline support for the saved Web App: the service worker caches the whole app
  // (bundle + 50 万 scene + sidecar) after the first online load, so it launches without a PC.
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Registration failure only loses offline caching; the app still runs online.
    });
  }

  const photos = await loadPhotoManifest();
  const photo: PhotoManifestItem = photos.find((p) => p.id === SCENE_ID) ?? photos[0];

  let windStrength = 0;
  let gustBoost = 0;
  let immersive = false;
  let immersionMix = 0;
  let revealProgress = 1;
  let revealActive = false;
  let settleFrames = 0;

  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    alpha: true,
    powerPreference: "high-performance"
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.id = "app-canvas";
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();

  const cameraRig = new THREE.Group();
  scene.add(cameraRig);

  const camera = new THREE.PerspectiveCamera(
    65,
    window.innerWidth / window.innerHeight,
    0.05,
    900
  );
  camera.position.set(0, 1.5, 0.35);
  cameraRig.add(camera);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 1.35, -1.0);
  controls.enableDamping = true;
  controls.update();

  // Immersion fade sphere around the viewer (transparent in MR, fades to black in Full Immersion)
  const surroundGeo = new THREE.SphereGeometry(420, 24, 16);
  const surroundMat = new THREE.MeshBasicMaterial({
    color: 0x020409,
    side: THREE.BackSide,
    transparent: true,
    opacity: 0,
    depthWrite: false
  });
  const surroundSphere = new THREE.Mesh(surroundGeo, surroundMat);
  cameraRig.add(surroundSphere);

  // Spark renderer (preUpdate: false recommended for WebXR low latency)
  const spark = new SparkRenderer({
    renderer,
    preUpdate: false,
    maxStdDev: Math.sqrt(8),
    minAlpha: 0.5 / 255,
    blurAmount: 0.35,
    minSortIntervalMs: 22
  });
  scene.add(spark);

  const effects = new MemoryEffectController();

  // sceneRoot origin == original camera position of the photo (y-up, ground at y = -cameraHeight).
  const sceneRoot = new THREE.Group();
  scene.add(sceneRoot);

  const sceneLocalBox = new THREE.Box3(
    new THREE.Vector3(-1.5, -1.5, -6),
    new THREE.Vector3(1.5, 1.5, -0.2)
  );

  let currentSplatMesh: SplatMesh | null = null;
  let currentSplatCount = 0;
  let currentSidecar: SceneSidecar | null = null;

  const statusLine = document.getElementById("status-line")!;
  const xrEnterBtn = document.getElementById("xr-enter-btn") as HTMLButtonElement;

  const setStatus = (msg: string) => {
    statusLine.textContent = msg;
  };

  const camWorld = new THREE.Vector3();
  const camForward = new THREE.Vector3();

  const readCameraPose = () => {
    camera.getWorldPosition(camWorld);
    camForward
      .set(0, 0, -1)
      .applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()));
    camForward.y = 0;
    if (camForward.lengthSq() < 1e-4) camForward.set(0, 0, -1);
    camForward.normalize();
  };

  /**
   * Refresh placement: put the photo scene directly in front of where the user is looking right now,
   * with the original camera viewpoint aligned to the eyes (same composition as the source photo).
   */
  const placeSceneInFrontOfView = () => {
    readCameraPose();
    const yaw = Math.atan2(-camForward.x, -camForward.z);
    sceneRoot.position.set(
      camWorld.x + camForward.x * REFRESH_DISTANCE,
      camWorld.y,
      camWorld.z + camForward.z * REFRESH_DISTANCE
    );
    sceneRoot.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    sceneRoot.scale.setScalar(SCENE_SCALE);
  };

  /** Desktop preview: sit the diorama on the floor in front of the orbit camera. */
  const placeSceneOnFloor = () => {
    readCameraPose();
    const yaw = Math.atan2(-camForward.x, -camForward.z);
    const camH = currentSidecar?.cameraHeight ?? camWorld.y;
    sceneRoot.position.set(
      camWorld.x + camForward.x * REFRESH_DISTANCE,
      camH,
      camWorld.z + camForward.z * REFRESH_DISTANCE
    );
    sceneRoot.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    sceneRoot.scale.setScalar(SCENE_SCALE);
  };

  const triggerReveal = () => {
    revealProgress = 0;
    revealActive = true;
    effects.revealProgress.value = 0;
    settleFrames = 3;
  };

  /**
   * Right-hand double pinch: show the photo (hidden on XR entry) in front of the current gaze
   * direction and replay the particle reveal.
   */
  const refreshPhotoAtView = () => {
    if (!sceneRoot.visible) sceneRoot.visible = true;
    placeSceneInFrontOfView();
    triggerReveal();
  };

  /** Left-hand pinch: MR passthrough <-> full immersion black sphere. */
  const toggleImmersion = () => {
    immersive = !immersive;
    settleFrames = 3;
  };

  // ---------------------------------------------------------------------------
  // Music: TimeMachine.mp3 loops from the first right-hand double pinch onwards.
  // Preloaded into a Blob (also primes the service-worker cache for offline use).
  // ---------------------------------------------------------------------------
  let musicBlobUrl: string | null = null;
  let musicPreload: Promise<string | null> | null = null;
  let musicAudio: HTMLAudioElement | null = null;

  const preloadMusic = (): Promise<string | null> => {
    if (!musicPreload) {
      musicPreload = fetch(MUSIC_URL)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.blob();
        })
        .then((blob) => {
          musicBlobUrl = URL.createObjectURL(blob);
          return musicBlobUrl;
        })
        .catch((err) => {
          debugState.lastErrors.push(`music preload: ${String(err)}`);
          return null;
        });
    }
    return musicPreload;
  };

  const startMusicOnce = () => {
    if (!musicAudio) {
      musicAudio = new Audio(musicBlobUrl ?? MUSIC_URL);
      musicAudio.loop = true;
      musicAudio.preload = "auto";
      musicAudio.volume = 1;
    }
    if (!debugState.musicStarted) {
      debugState.musicStarted = true;
      console.info("[wim] first right double pinch -> start looping music");
    }
    // Subsequent right double pinches never restart the track; they only make sure it is still playing.
    if (musicAudio.paused) {
      const p = musicAudio.play();
      if (p && typeof p.catch === "function") {
        p.catch((err) => debugState.lastErrors.push(`music play: ${String(err)}`));
      }
    }
    if (!musicBlobUrl) void preloadMusic();
  };

  /** Stop the loop music (leaving the MR session / the app) and rewind it for the next start. */
  const stopMusic = () => {
    if (musicAudio) {
      musicAudio.pause();
      try {
        musicAudio.currentTime = 0;
      } catch {
        // Not seekable yet; nothing to rewind.
      }
    }
    debugState.musicStarted = false;
  };
  window.addEventListener("pagehide", stopMusic);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopMusic();
  });

  /** Fist held: strong gust of wind that decays back to the always-on breeze. */
  const triggerGust = () => {
    gustBoost = 1.2;
  };

  async function loadScene(): Promise<void> {
    const spzUrl = photo.highSpzUrl;
    const jsonUrl = photo.highJsonUrl;
    setStatus(`正在加载 ${photo.title}（50 万高清）...`);

    let sidecar: SceneSidecar | null = null;
    try {
      const res = await fetch(jsonUrl);
      if (res.ok) {
        sidecar = (await res.json()) as SceneSidecar;
      }
    } catch {
      // Optional sidecar fallback
    }

    const mesh = new SplatMesh({
      url: spzUrl,
      objectModifier: effects.modifier
    });

    try {
      await mesh.initialized;
    } catch (err) {
      setStatus(`场景加载失败（${spzUrl}）：请确认 .spz 文件存在。`);
      console.error(err);
      return;
    }

    currentSplatMesh = mesh;
    currentSplatCount = mesh.numSplats || mesh.splats?.getNumSplats() || 0;
    currentSidecar = sidecar;
    effects.applySidecar(sidecar, photo.defaultWaterBox);

    const box = mesh.getBoundingBox(true);
    if (!box.isEmpty()) {
      sceneLocalBox.copy(box);
      const nearD = Math.max(0.15, -box.max.z);
      const farD = Math.max(nearD + 0.5, -box.min.z);
      effects.revealDepth.value.set(nearD, farD);
    }

    sceneRoot.add(mesh);
    placeSceneOnFloor();
    triggerReveal();
    mesh.updateVersion();
    settleFrames = 4;

    setStatus(`已就绪：${photo.title} · 50 万高清`);
    debugState.activePhoto = photo.id;
    debugState.splatCount = currentSplatCount;

    // Measurement (for tuning): how far the splats really are from the eye when the scene origin
    // sits REFRESH_DISTANCE in front of the camera (camera == local (0, 0, +REFRESH_DISTANCE)).
    setTimeout(() => {
      try {
        const camZ = REFRESH_DISTANCE;
        const kScale = SCENE_SCALE;
        let minD = Infinity;
        let nearest: number[] | null = null;
        let minSurf = Infinity;
        let nearestSurf: number[] | null = null;
        const binSize = 0.25;
        const bins = new Array(120).fill(0); // up to 30 m
        let total = 0;
        mesh.forEachSplat((_i, center, scales, _q, opacity) => {
          if (opacity < 0.05) return;
          const dx = center.x * kScale;
          const dy = center.y * kScale;
          const dz = center.z * kScale - camZ;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          total++;
          bins[Math.min(bins.length - 1, Math.floor(d / binSize))]++;
          if (d < minD) {
            minD = d;
            nearest = [+center.x.toFixed(3), +center.y.toFixed(3), +center.z.toFixed(3), +opacity.toFixed(2)];
          }
          const s = Math.max(Math.abs(scales.x), Math.abs(scales.y), Math.abs(scales.z));
          const surf = Math.max(0, d - s);
          if (surf < minSurf) {
            minSurf = surf;
            nearestSurf = [+center.x.toFixed(3), +center.y.toFixed(3), +center.z.toFixed(3), +s.toFixed(3)];
          }
        });
        const pct = (p: number) => {
          const target = total * p;
          let acc = 0;
          for (let i = 0; i < bins.length; i++) {
            acc += bins[i];
            if (acc >= target) return +(i * binSize).toFixed(2);
          }
          return 30;
        };
        debugState.measure = {
          total,
          scale: kScale,
          walkInDepth: WALK_IN_DEPTH,
          nearestCenterDistance: +minD.toFixed(3),
          nearestCenter: nearest,
          nearestSurfaceDistance: +minSurf.toFixed(3),
          nearestSurface: nearestSurf,
          percentiles: { p1: pct(0.01), p5: pct(0.05), p25: pct(0.25), p50: pct(0.5), p75: pct(0.75), p95: pct(0.95) },
          box: [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z].map((v) => +v.toFixed(3))
        };
      } catch (err) {
        debugState.lastErrors.push(`measure: ${String(err)}`);
      }
    }, 800);
  }

  const sparkXr = new SparkXr({
    renderer,
    element: xrEnterBtn,
    mode: "arvr",
    referenceSpaceType: "local-floor",
    enableHands: true,
    allowMobileXr: true,
    frameBufferScaleFactor: 0.85,
    button: {
      enterArText: "进入 PICO 4 Ultra MR 空间",
      exitArText: "退出 MR 空间",
      enterVrText: "进入 PICO VR 空间",
      exitVrText: "退出 VR 空间"
    },
    onReady: (supported) => {
      debugState.xrSupported = supported;
      debugState.xrMode = sparkXr.mode;
      if (!supported) {
        xrEnterBtn.textContent = "桌面浏览器预览模式 (Headset 请用 PICO 浏览器打开)";
        xrEnterBtn.disabled = true;
      } else {
        xrEnterBtn.disabled = false;
        xrEnterBtn.textContent = "进入 PICO 4 Ultra MR 空间";
      }
    },
    onEnterXr: () => {
      document.getElementById("hud")!.style.display = "none";
      controls.enabled = false;
      debugState.framesInXr = 0;
      // Entering MR starts as pure passthrough: no photo/splat until the first right-hand double pinch.
      sceneRoot.visible = false;
    },
    onExitXr: () => {
      document.getElementById("hud")!.style.display = "block";
      controls.enabled = true;
      stopMusic();
      cameraRig.position.set(0, 0, 0);
      cameraRig.quaternion.identity();
      camera.position.set(0, 1.5, 0.35);
      camera.quaternion.setFromEuler(new THREE.Euler(-0.09, 0, 0));
      // Back to the 2D preview: show the photo again as before.
      sceneRoot.visible = true;
      placeSceneOnFloor();
    }
  });

  const xrInput = new XrInteractionManager({
    renderer,
    camera,
    cameraRig,
    sparkXr,
    sceneRoot,
    sceneLocalBox,
    callbacks: {
      onRefreshPhoto: () => {
        startMusicOnce();
        refreshPhotoAtView();
      },
      onToggleImmersion: () => toggleImmersion(),
      onGust: () => triggerGust()
    }
  });
  debugState.hand = xrInput.handDebug;

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  void loadScene().then(() => {
    // Preload the music after the scene so it never competes with the 50 万 splat download.
    void preloadMusic();
  });

  let lastTimeMs = performance.now();
  let fpsAccum = 0;
  let fpsFrames = 0;
  let currentFps = 72;

  renderer.setAnimationLoop((nowMs, xrFrame) => {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastTimeMs) / 1000));
    lastTimeMs = nowMs;
    const nowSec = nowMs / 1000;

    fpsAccum += dt;
    fpsFrames++;
    if (fpsAccum >= 0.5) {
      currentFps = fpsFrames / fpsAccum;
      fpsAccum = 0;
      fpsFrames = 0;
      debugState.fps = +currentFps.toFixed(1);
    }

    if (!renderer.xr.isPresenting) {
      controls.update();
    } else {
      debugState.framesInXr++;
    }

    const baseLayer = renderer.xr.getSession()?.renderState.baseLayer;
    debugState.isPresenting = renderer.xr.isPresenting;
    debugState.hasBaseLayer = !!baseLayer;
    debugState.baseLayerSize = baseLayer
      ? [baseLayer.framebufferWidth, baseLayer.framebufferHeight]
      : null;
    debugState.splatCount = currentSplatCount;
    debugState.musicPlaying = !!musicAudio && !musicAudio.paused && !musicAudio.ended;
    debugState.musicSrc = musicAudio ? musicAudio.src : "";

    xrInput.update(dt, nowSec, xrFrame);

    // Update Spread Reveal progress
    if (revealActive) {
      revealProgress = Math.min(1, revealProgress + dt / 2.8);
      effects.revealProgress.value = revealProgress;
      if (revealProgress >= 1) {
        revealActive = false;
        settleFrames = Math.max(settleFrames, 2);
      }
    }

    // Wind: always-on gentle breeze; a fist gust adds a temporary boost that decays back to 1x.
    windStrength = THREE.MathUtils.lerp(windStrength, 1, 1 - Math.exp(-1.6 * dt));
    gustBoost *= Math.exp(-1.1 * dt);
    if (gustBoost < 0.002) gustBoost = 0;
    effects.windStrength.value = Math.min(2.2, windStrength * (1 + gustBoost));

    // Update Immersion surround sphere & edgeMix (off by default = MR passthrough)
    const targetImm = immersive ? 1 : 0;
    immersionMix = THREE.MathUtils.lerp(immersionMix, targetImm, 1 - Math.exp(-2.4 * dt));
    if (Math.abs(immersionMix - targetImm) < 0.002) immersionMix = targetImm;
    effects.edgeMix.value = immersionMix;
    surroundMat.opacity = renderer.xr.isPresenting ? immersionMix * 0.96 : 0.92 * immersionMix;
    surroundSphere.visible = immersionMix > 0.005;

    // Update Reach Dissolve uniforms
    effects.touchA.value.set(
      xrInput.reach.leftLocal.x,
      xrInput.reach.leftLocal.y,
      xrInput.reach.leftLocal.z,
      xrInput.reach.leftAmount
    );
    effects.touchB.value.set(
      xrInput.reach.rightLocal.x,
      xrInput.reach.rightLocal.y,
      xrInput.reach.rightLocal.z,
      xrInput.reach.rightAmount
    );
    effects.time.value = nowSec;

    const effectsAnimating =
      revealActive ||
      windStrength > 0.001 ||
      gustBoost > 0 ||
      immersionMix > 0.001 ||
      xrInput.reach.leftAmount > 0.002 ||
      xrInput.reach.rightAmount > 0.002;

    if (currentSplatMesh && (effectsAnimating || settleFrames > 0)) {
      currentSplatMesh.updateVersion();
      if (!effectsAnimating && settleFrames > 0) {
        settleFrames--;
      }
    }

    renderer.render(scene, camera);

    // Clear active XR renderTarget at end of frame so SparkRenderer's async setTimeout
    // work (generate/readbackDepth) never rebinds XR swapchain FBOs outside rAF.
    if (renderer.xr.isPresenting) {
      renderer.setRenderTarget(null);
    }
  });
}

void bootstrap();