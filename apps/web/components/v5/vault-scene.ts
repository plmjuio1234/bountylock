import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

const LOOP_SECONDS = 2.8;
const STILL_TIME = 0.62;
const AVAILABLE_X = -0.74;
const RESERVED_X = 0;
const PAID_X = 0.74;
const AVAILABLE_COUNT = 6;
const RESERVED_COUNT = 9;
const PAID_COUNT = 4;

const coinY = (index: number) => -0.97 + index * 0.083;
const easeOutCubic = (u: number) => 1 - Math.pow(1 - u, 3);

function backdropTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1024;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("2D canvas unavailable");
  g.fillStyle = "#eef1fb";
  g.fillRect(0, 0, 1024, 1024);
  const blobs: [number, number, number, string][] = [
    [120, 980, 620, "rgba(70,110,245,.85)"],
    [380, 200, 520, "rgba(150,200,255,.75)"],
    [860, 960, 560, "rgba(250,150,110,.8)"],
    [960, 120, 480, "rgba(255,215,160,.85)"],
    [560, 520, 420, "rgba(215,190,255,.55)"],
  ];
  for (const [x, y, r, color] of blobs) {
    const gradient = g.createRadialGradient(x, y, 0, x, y, r);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gradient;
    g.fillRect(0, 0, 1024, 1024);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function shadowTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("2D canvas unavailable");
  const gradient = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  gradient.addColorStop(0, "rgba(20,30,70,.45)");
  gradient.addColorStop(1, "rgba(20,30,70,0)");
  g.fillStyle = gradient;
  g.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(canvas);
}

export function mountVaultScene(host: HTMLElement, canvas: HTMLCanvasElement, { mini }: { mini: boolean }) {
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const background = backdropTexture();
  scene.background = background;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment = pmrem.fromScene(room, 0.04).texture;
  scene.environment = environment;
  scene.environmentIntensity = 0.85;

  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(3, 5, 4);
  scene.add(key);

  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 50);
  if (mini) {
    camera.position.set(0, 0.6, 9.6);
    camera.lookAt(0, 0.25, 0);
  } else {
    camera.position.set(0, 0.9, 10.2);
    camera.lookAt(0, 0.05, 0);
  }

  const lock = new THREE.Group();
  scene.add(lock);

  const glass = new THREE.MeshPhysicalMaterial({
    transmission: 1,
    roughness: 0.015,
    thickness: 0.35,
    ior: 1.22,
    attenuationColor: new THREE.Color("#e4ecff"),
    attenuationDistance: 24,
    dispersion: 3,
    clearcoat: 1,
    clearcoatRoughness: 0.04,
    specularIntensity: 0.55,
  });
  lock.add(new THREE.Mesh(new RoundedBoxGeometry(2.6, 2.1, 1.2, 8, 0.34), glass));

  const chrome = new THREE.MeshPhysicalMaterial({ color: 0xeef0f5, metalness: 1, roughness: 0.14, clearcoat: 0.7 });
  const base = new THREE.Mesh(new RoundedBoxGeometry(2.72, 0.2, 1.3, 4, 0.08), chrome);
  base.position.y = -1.12;
  lock.add(base);

  const shackle = new THREE.Group();
  lock.add(shackle);
  const arc = new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.12, 32, 128, Math.PI), chrome);
  arc.position.y = 1.6;
  shackle.add(arc);
  const legGeometry = new THREE.CylinderGeometry(0.12, 0.12, 0.62, 32);
  for (const x of [-0.8, 0.8]) {
    const leg = new THREE.Mesh(legGeometry, chrome);
    leg.position.set(x, 1.29, 0);
    shackle.add(leg);
  }

  const coinGeometry = new THREE.CylinderGeometry(0.34, 0.34, 0.075, 72);
  const coinMaterial = (color: THREE.Color) =>
    new THREE.MeshPhysicalMaterial({ color, metalness: 1, roughness: 0.26, clearcoat: 0.6, clearcoatRoughness: 0.2 });
  const availableColor = new THREE.Color("#6f93ff");
  const reservedColor = new THREE.Color("#f2a943");
  const paidColor = new THREE.Color("#3fbf8f");

  let seed = 7;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const stack = (x: number, count: number, color: THREE.Color) => {
    const material = coinMaterial(color);
    for (let i = 0; i < count; i++) {
      const coin = new THREE.Mesh(coinGeometry, material);
      coin.position.set(x + (random() - 0.5) * 0.04, coinY(i), (random() - 0.5) * 0.04);
      coin.rotation.y = random() * 6;
      lock.add(coin);
    }
  };
  stack(AVAILABLE_X, AVAILABLE_COUNT, availableColor);
  stack(RESERVED_X, RESERVED_COUNT, reservedColor);
  stack(PAID_X, PAID_COUNT, paidColor);

  const flyers = [0, 1].map(() => {
    const material = coinMaterial(availableColor.clone());
    const coin = new THREE.Mesh(coinGeometry, material);
    lock.add(coin);
    return { coin, material };
  });

  const shadowMap = shadowTexture();
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, map: shadowMap }),
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -1.23;
  shadow.scale.set(4.4, 2, 1);
  lock.add(shadow);

  let pointerX = 0;
  const onPointerMove = (event: PointerEvent) => {
    const rect = host.getBoundingClientRect();
    pointerX = (event.clientX - rect.left) / rect.width - 0.5;
  };
  host.addEventListener("pointermove", onPointerMove);

  const frame = (t: number) => {
    const cycle = Math.floor(t / LOOP_SECONDS);
    const phase = t - cycle * LOOP_SECONDS;
    const moving = flyers[cycle % 2];
    const waiting = flyers[(cycle + 1) % 2];
    const e = easeOutCubic(Math.min(phase / 1.25, 1));
    moving.coin.position.set(
      AVAILABLE_X + (RESERVED_X - AVAILABLE_X) * e,
      coinY(AVAILABLE_COUNT) + (coinY(RESERVED_COUNT) - coinY(AVAILABLE_COUNT)) * e + Math.sin(Math.PI * e),
      0,
    );
    moving.coin.rotation.set(0, 0, Math.PI * 2 * e);
    moving.material.color.copy(availableColor).lerp(reservedColor, Math.min(1, Math.max(0, (e - 0.35) / 0.5)));
    const out = Math.max(0, (phase - 2.25) / 0.55);
    moving.coin.scale.setScalar(1 - easeOutCubic(Math.min(out, 1)) * 0.999);
    waiting.coin.position.set(AVAILABLE_X, coinY(AVAILABLE_COUNT), 0);
    waiting.coin.rotation.set(0, 0, 0);
    waiting.material.color.copy(availableColor);
    waiting.coin.scale.setScalar(Math.max(0.001, easeOutCubic(Math.min(out, 1))));
    const land = phase - 1.25;
    shackle.position.y = land > 0 && land < 0.6 ? -0.07 * Math.exp(-6 * land) * Math.cos(14 * land) : 0;
    lock.rotation.y = -0.42 + 0.1 * Math.sin(t * 0.45) + pointerX * 0.35;
    lock.rotation.x = 0.1;
    lock.position.y = 0.06 * Math.sin(t * 0.9);
    renderer.render(scene, camera);
  };

  const resize = () => {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (still) frame(STILL_TIME);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  if (still) {
    frame(STILL_TIME);
  } else {
    const start = performance.now();
    renderer.setAnimationLoop(() => frame((performance.now() - start) / 1000));
  }

  return () => {
    renderer.setAnimationLoop(null);
    observer.disconnect();
    host.removeEventListener("pointermove", onPointerMove);
    scene.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material.dispose();
      }
    });
    room.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material.dispose();
      }
    });
    background.dispose();
    shadowMap.dispose();
    environment.dispose();
    pmrem.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  };
}
