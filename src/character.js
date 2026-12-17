import { Render, FunctionAnimation } from "skin3d";
import { PointLight, Vector3 } from "three";
import { Director } from "./director.js";

/**
 * Builds the 3D character: one viewer, one director, three lights.
 * The camera is framed for a full-body standing view with headroom for the plinth.
 */
export async function createCharacter({ canvas, wrap, skinUrl = "/skin/skin.png", onMood = () => {}, skipIntro = false }) {
  const measure = () => {
    const rect = wrap.getBoundingClientRect();
    return {
      w: Math.max(1, Math.round(rect.width)),
      h: Math.max(1, Math.round(rect.height)),
    };
  };

  const { w, h } = measure();

  // The renderer owns the drawing buffer; CSS owns the display size. Re-asserting
  // the inline box after every setSize keeps the two from drifting apart.
  const lockBox = () => {
    canvas.style.position = "absolute";
    canvas.style.inset = "0";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
  };

  const viewer = new Render({
    canvas,
    width: w,
    height: h,
    pixelRatio: "match-device",
    maxPixelRatio: 2,
    enableFXAA: true,
    enableRotation: false,
    allowZoom: false,
    materialType: "standard",
    fov: 38,
    zoom: 0.54,
    background: null,
  });

  lockBox();

  viewer.controls.enabled = false;
  viewer.controls.enablePan = false;

  // frame the standing figure a little below centre so the plinth has room
  viewer.camera.position.y = 7;

  viewer.globalLight.intensity = 1.15;
  viewer.cameraLight.intensity = 0;

  const key = new PointLight(0xffdcae, 4.6, 0, 2);
  key.position.set(-30, 30, 30);
  const rim = new PointLight(0x9ad2be, 3.1, 0, 2);
  rim.position.set(34, 16, -30);
  const fill = new PointLight(0xcfe0ff, 0.5, 0, 2);
  fill.position.set(4, -18, 22);
  viewer.scene.add(key, rim, fill);

  const director = new Director({
    reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    onMood,
  });

  // The account skin (or the neutral fallback) is fully loaded before the model
  // is shown, so the character never appears with a placeholder skin first.
  try {
    await viewer.loadSkin(skinUrl, { model: "auto-detect" });
  } catch (error) {
    if (skinUrl === "/skin/skin.png") throw error;
    console.warn("skin unavailable, using the default", error);
    await viewer.loadSkin("/skin/skin.png", { model: "auto-detect" });
  }

  viewer.animation = new FunctionAnimation((player, _progress, delta) => {
    director.sample(player, delta);
  });

  // begin the entrance only once the model is on screen
  const hash = window.location.hash;
  if (hash.includes("walk")) {
    director.start();
    director.enterT = 1.05;
    director.frozen = true;
    director.current = director.pose();
  } else if (hash.includes("asleep")) {
    director.mode = "idle";
    director.forceAsleep();
  } else if (skipIntro || hash.includes("skipintro")) {
    director.mode = "idle";
  } else {
    director.start();
  }

  // Project the model's sole onto the canvas so the plinth and nameplate can sit
  // exactly under the feet at any size, zoom, or aspect.
  const footPoint = new Vector3(0, -16, 0);
  const placeFeet = () => {
    viewer.camera.updateMatrixWorld();
    const projected = footPoint.clone().project(viewer.camera);
    const y = (1 - (projected.y + 1) / 2) * viewer.height;
    wrap.style.setProperty("--feet-y", `${y.toFixed(1)}px`);
  };

  const sync = () => {
    const rect = wrap.getBoundingClientRect();
    const nextW = Math.max(1, Math.round(rect.width));
    const nextH = Math.max(1, Math.round(rect.height));
    viewer.setSize(nextW, nextH);
    lockBox();
    placeFeet();
  };

  sync();

  const ro = new ResizeObserver(() => sync());
  ro.observe(wrap);
  window.addEventListener("resize", sync);
  if (document.fonts?.ready) document.fonts.ready.then(sync);

  const onPointerMove = (event) => {
    const rect = canvas.getBoundingClientRect();
    const inside =
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom;
    if (!inside) {
      director.setPointer(0, 0, false);
      return;
    }
    const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
    director.setPointer(nx, ny, true);
  };

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerleave", () => director.setPointer(0, 0, false));
  canvas.addEventListener("pointerdown", () => {
    director.interact();
    director.waveOnce();
  });
  window.addEventListener("keydown", () => director.interact(), { passive: true });

  return {
    viewer,
    director,
    sync,
    greet: () => director.waveOnce(),
    cheer: () => director.cheerOnce(),
    destroy() {
      ro.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("pointermove", onPointerMove);
      viewer.dispose();
    },
  };
}
