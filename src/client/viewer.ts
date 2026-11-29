// Orbit viewer for GLB/glTF (incl. Draco + WebP), OBJ/MTL and STL previews.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

declare global {
  interface Window {
    __FORMROOM_NO_WEBGL?: boolean;
  }
}

function webglAvailable(): boolean {
  if (window.__FORMROOM_NO_WEBGL) return false;
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

function setStatus(stage: HTMLElement, state: string, msg: string | null, busy = false): void {
  stage.dataset.state = state;
  const box = stage.querySelector<HTMLElement>('.stage-status');
  if (!box) return;
  if (msg === null) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.classList.toggle('static', !busy);
  const spinner = box.querySelector<HTMLElement>('.spinner');
  if (spinner) spinner.hidden = !busy;
  const m = box.querySelector<HTMLElement>('.stage-msg');
  if (m) m.textContent = msg;
}

function fail(stage: HTMLElement, state: string, msg: string): void {
  setStatus(stage, state, msg, false);
  stage.querySelectorAll<HTMLButtonElement>('.stage-tools button').forEach((b) => {
    if (b.dataset.act !== 'fullscreen') b.disabled = true;
  });
}

/** Mounts the viewer; resolves to a dispose function once the model is showing (undefined on failure). */
export async function mountViewer(stage: HTMLElement): Promise<(() => void) | undefined> {
  const url = stage.dataset.modelUrl!;
  const format = (stage.dataset.format ?? 'glb').toLowerCase();
  const host = stage.querySelector<HTMLElement>('.stage-canvas')!;
  if (!webglAvailable()) {
    fail(stage, 'no-webgl', '3D preview unavailable: WebGL is turned off or not supported in this browser. You can still download the model.');
    return;
  }
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  } catch {
    fail(stage, 'no-webgl', '3D preview unavailable: WebGL could not start in this browser. You can still download the model.');
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  host.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x2a3a30, 0.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(3, 6, 4);
  scene.add(sun);
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  const resize = () => {
    const w = host.clientWidth || 640;
    const h = host.clientHeight || 480;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  new ResizeObserver(resize).observe(host);
  resize();

  const publish = () => {
    const off = camera.position.clone().sub(controls.target);
    stage.dataset.distance = off.length().toFixed(4);
    stage.dataset.azimuth = controls.getAzimuthalAngle().toFixed(4);
    stage.dataset.polar = controls.getPolarAngle().toFixed(4);
  };

  let object: THREE.Object3D;
  try {
    object = await loadModel(url, format, (p) => setStatus(stage, 'loading', p === null ? 'Loading 3D preview…' : `Loading 3D preview… ${p}%`, true));
  } catch (e) {
    console.warn('MyAssets preview failed', e);
    renderer.domElement.remove();
    fail(stage, 'error', `This preview could not be rendered (${(e as Error).message || 'unsupported content'}). The download still works.`);
    return;
  }
  scene.add(object);

  // Frame the object automatically.
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) {
    fail(stage, 'error', 'This model has no visible geometry to preview. The download still works.');
    return;
  }
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(size.length() / 2, 1e-4);
  const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.05;
  camera.near = dist / 200;
  camera.far = dist * 200;
  camera.updateProjectionMatrix();
  camera.position.copy(center).add(new THREE.Vector3(0.9, 0.45, 1).normalize().multiplyScalar(dist));
  controls.target.copy(center);
  controls.minDistance = radius * 0.2;
  controls.maxDistance = dist * 6;
  controls.update();
  controls.saveState();
  publish();
  stage.dataset.initialDistance = stage.dataset.distance;
  stage.dataset.initialAzimuth = stage.dataset.azimuth;

  // Auto-rotate: on by default (off for reduced motion and thumbnail renders); any manual interaction pauses it.
  const autoBtn = stage.querySelector<HTMLButtonElement>('[data-act="auto-rotate"]');
  const thumbMode = new URLSearchParams(location.search).has('thumb');
  const setAuto = (on: boolean) => {
    controls.autoRotate = on;
    controls.autoRotateSpeed = 1.6;
    stage.dataset.autoRotate = on ? 'on' : 'off';
    if (autoBtn) {
      autoBtn.setAttribute('aria-pressed', String(on));
      autoBtn.innerHTML = on ? '&#10074;&#10074; Pause' : '&#8635; Rotate';
      autoBtn.setAttribute('aria-label', on ? 'Pause auto-rotate' : 'Start auto-rotate');
    }
  };
  setAuto(!thumbMode && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const stopAuto = () => {
    if (controls.autoRotate) setAuto(false);
  };
  renderer.domElement.addEventListener('pointerdown', stopAuto);
  renderer.domElement.addEventListener('wheel', stopAuto, { passive: true });
  let lastPublish = 0;
  controls.addEventListener('change', () => {
    const t = performance.now();
    if (controls.autoRotate && t - lastPublish < 250) return;
    lastPublish = t;
    publish();
  });

  let running = true;
  const loop = () => {
    if (!running) return;
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(loop);
  };
  loop();
  setStatus(stage, 'ready', null);

  // Drop any leftover drag inertia (damping) so manual moves and reset are exact.
  const settle = () => {
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
  };
  const rotate = (dAz: number, dPolar = 0) => {
    settle();
    const off = camera.position.clone().sub(controls.target);
    const s = new THREE.Spherical().setFromVector3(off);
    s.theta += dAz;
    s.phi = THREE.MathUtils.clamp(s.phi + dPolar, 0.05, Math.PI - 0.05);
    off.setFromSpherical(s);
    camera.position.copy(controls.target).add(off);
    controls.update();
    publish();
  };
  const zoom = (factor: number) => {
    settle();
    const off = camera.position.clone().sub(controls.target);
    const len = THREE.MathUtils.clamp(off.length() * factor, controls.minDistance, controls.maxDistance);
    camera.position.copy(controls.target).add(off.setLength(len));
    controls.update();
    publish();
  };
  const reset = () => {
    settle();
    controls.reset();
    settle();
    publish();
  };
  const fullscreen = async () => {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }
    if (stage.requestFullscreen && document.fullscreenEnabled) {
      try {
        await stage.requestFullscreen();
        return;
      } catch {
        /* fall back below */
      }
    }
    stage.classList.toggle('pseudo-fullscreen');
    document.body.classList.toggle('no-scroll', stage.classList.contains('pseudo-fullscreen'));
    stage.dataset.fullscreen = stage.classList.contains('pseudo-fullscreen') ? 'fallback' : 'off';
    resize();
  };
  document.addEventListener('fullscreenchange', () => {
    stage.dataset.fullscreen = document.fullscreenElement === stage ? 'native' : 'off';
    setTimeout(resize, 50);
  });
  const actions: Record<string, () => void> = {
    'auto-rotate': () => setAuto(!controls.autoRotate),
    'zoom-in': () => zoom(0.8),
    'zoom-out': () => zoom(1.25),
    'rotate-left': () => rotate(-Math.PI / 12),
    'rotate-right': () => rotate(Math.PI / 12),
    reset,
    fullscreen: () => void fullscreen(),
  };
  stage.querySelectorAll<HTMLButtonElement>('.stage-tools button').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.act !== 'auto-rotate' && b.dataset.act !== 'fullscreen') stopAuto();
      actions[b.dataset.act ?? '']?.();
    });
  });
  host.addEventListener('keydown', (ev) => {
    const k = ev.key;
    if (k !== 'Tab' && k !== 'Shift') stopAuto();
    const map: Record<string, () => void> = {
      ArrowLeft: () => rotate(-Math.PI / 24),
      ArrowRight: () => rotate(Math.PI / 24),
      ArrowUp: () => rotate(0, -Math.PI / 24),
      ArrowDown: () => rotate(0, Math.PI / 24),
      '+': () => zoom(0.85),
      '=': () => zoom(0.85),
      '-': () => zoom(1 / 0.85),
      r: reset,
      R: reset,
      '0': reset,
      f: () => void fullscreen(),
      F: () => void fullscreen(),
      Escape: () => {
        if (stage.classList.contains('pseudo-fullscreen')) void fullscreen();
      },
    };
    if (map[k]) {
      ev.preventDefault();
      map[k]();
    }
  });
  window.addEventListener('pagehide', () => {
    running = false;
  });
  return () => {
    running = false;
    controls.dispose();
    renderer.dispose();
    pmrem.dispose();
    renderer.domElement.remove();
  };
}

function progressCb(cb: (p: number | null) => void) {
  return (e: ProgressEvent) => cb(e.lengthComputable && e.total ? Math.round((e.loaded / e.total) * 100) : null);
}

export async function loadModel(url: string, format: string, onProgress: (p: number | null) => void): Promise<THREE.Object3D> {
  if (format === 'glb' || format === 'gltf') {
    const loader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath('/draco/');
    loader.setDRACOLoader(draco);
    const gltf = await loader.loadAsync(url, progressCb(onProgress));
    return gltf.scene;
  }
  if (format === 'obj') {
    const text = await (await fetch(url)).text();
    const mtl = /^mtllib\s+(.+?)\s*$/m.exec(text)?.[1];
    const objLoader = new OBJLoader();
    if (mtl) {
      const base = url.slice(0, url.lastIndexOf('/') + 1);
      const ml = new MTLLoader();
      ml.setResourcePath(base);
      const materials = await ml.loadAsync(base + mtl.split('/').map(encodeURIComponent).join('/'));
      materials.preload();
      objLoader.setMaterials(materials);
    }
    return objLoader.parse(text);
  }
  if (format === 'stl') {
    const geo = await new STLLoader().loadAsync(url, progressCb(onProgress));
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xc9c2b4, roughness: 0.6, metalness: 0.05 }));
  }
  if (format === 'fbx') {
    const obj = await new FBXLoader().loadAsync(url, progressCb(onProgress));
    obj.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        const mat = m as THREE.MeshPhongMaterial;
        if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
      }
    });
    return obj;
  }
  throw new Error(`no web preview for ${format.toUpperCase()}`);
}