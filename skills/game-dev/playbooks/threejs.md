# 3D games with three.js

Read this before writing or fixing a three.js game: directions, light, alignment, endless worlds, speed.

## Setup

- Modules do not load from `file://`: the page needs a server (`python3 -m http.server`, or the project's dev server),
  and the user must be told so. Keep three.js in the project (`npm install three`), not on a CDN.
- Without a bundler, map the imports before the first module script:

```html
<script type="importmap">
  {
    "imports": {
      "three": "./node_modules/three/build/three.module.js",
      "three/addons/": "./node_modules/three/examples/jsm/"
    }
  }
</script>
```

- Put everything a test needs on `window.game`: `{ ready, scene, camera, renderer, THREE, player, sun }`.
- Split the code early (`world.js`, `player.js`, `sky.js`, `main.js`): one 2,000-line file costs you a long read for
  every change.

## Directions

Right-handed, y up, 1 unit = 1 metre. Build every vehicle and character with its nose toward **-z**, right side +x.

| Local turn, positive angle | What it does         |
| -------------------------- | -------------------- |
| `rotateX(a)`               | nose up              |
| `rotateY(a)`               | nose to the **left** |
| `rotateZ(a)`               | bank to the **left** |

- Turn a flying thing with `rotateX/Y/Z` (its own axes). Adding to `rotation.x` and `rotation.z` breaks as soon as it banks.
- Its forward direction: `new THREE.Vector3(0, 0, -1).applyQuaternion(plane.quaternion)`.
- Two traps: `lookAt` points a camera's **-z** but any other object's **+z** at the target, and `getWorldDirection` has the
  same difference. A model that flies backwards is one of these: turn the mesh by `Math.PI` inside a parent group, once.

## One sun

"The light should come from the sun" means that one direction drives everything: the light, the visible sun, the sky, the
glint on the water. Keep it in one constant and never type a light position anywhere else.

```js
// From the world toward the sun.
const SUN_DIR = new THREE.Vector3(0.5, 0.6, -0.4).normalize();

const sunLight = new THREE.DirectionalLight(0xfff1d6, 3);
sunLight.castShadow = true;
sunLight.shadow.mapSize.set(2048, 2048);
Object.assign(sunLight.shadow.camera, { left: -80, right: 80, top: 80, bottom: -80, near: 1, far: 400 });
sunLight.shadow.normalBias = 0.05;
scene.add(sunLight, sunLight.target); // the target only works when it is in the scene

const sunMesh = new THREE.Mesh(
  new THREE.SphereGeometry(1, 24, 16),
  new THREE.MeshBasicMaterial({ color: 0xfff4d0, fog: false }),
);
scene.add(sunMesh, new THREE.HemisphereLight(0xbfdcff, 0x40566b, 1));

// Every frame, after the camera has moved: the light and its shadows travel with the player.
function placeSun(focus) {
  sunLight.target.position.copy(focus);
  sunLight.position.copy(focus).addScaledVector(SUN_DIR, 200);
  // As far away as can be drawn, and scaled to match, so it is the same size in the sky whatever camera.far is.
  sunMesh.position.copy(camera.position).addScaledVector(SUN_DIR, camera.far * 0.8);
  sunMesh.scale.setScalar(camera.far * 0.025);
}
```

- Also needed: `renderer.shadowMap.enabled = true`, `castShadow` on what throws a shadow and `receiveShadow` on what it falls on.
- `MeshBasicMaterial` ignores light: use `MeshStandardMaterial` or `MeshLambertMaterial` on anything the sun should shade.
- Check it by numbers: `sunLight.position.clone().sub(sunLight.target.position).normalize().dot(SUN_DIR)` is 1, and
  shadows fall toward `-SUN_DIR`. Then look: with the sun behind the camera things are bright, against it they are dark.
- Too dark or washed out: change light intensity (sun 2-4, sky 0.5-1.5) before colours. Colour textures need
  `texture.colorSpace = THREE.SRGBColorSpace`.

## Alignment

Measure, then move; never nudge by eye. A part's position is relative to its parent, and a geometry's origin is its
centre unless you move it.

```js
const boxOf = (o) => new THREE.Box3().setFromObject(o);

/** Stand an object on a height (its parent neither turned nor scaled). */
function standOn(o, y) {
  o.updateWorldMatrix(true, true);
  o.position.y += y - boxOf(o).min.y;
}
```

- Hinge points (propeller, door, wing): `geometry.translate(...)` so the origin is at the hinge, then rotate the mesh.
- `parent.add(child)` reads the child's position in the parent's space; `parent.attach(child)` keeps it where it is.
- For parts that should touch, compare the edges: `boxOf(wing).min.x` against `boxOf(body).max.x`. A gap or an overlap over
  a few centimetres shows.

## The loop

```js
const STEP = 1 / 60;
let last;
let behind = 0;
renderer.setAnimationLoop((now) => {
  const dt = Math.min(0.1, (now - (last ?? now)) / 1000);
  last = now;
  behind += dt;
  for (; behind >= STEP; behind -= STEP) update(STEP);
  followCamera(dt);
  placeSun(player.position);
  renderer.render(scene, camera);
});

// A chase camera: behind and above, catching up at the same speed at any frame rate.
const SEAT = new THREE.Vector3(0, 3, 12);
function followCamera(dt) {
  const want = SEAT.clone().applyQuaternion(player.quaternion).add(player.position);
  camera.position.lerp(want, 1 - Math.exp(-5 * dt));
  camera.lookAt(player.position);
}
```

On resize: `camera.aspect`, `camera.updateProjectionMatrix()`, `renderer.setSize(w, h)`.

## An endless world

Everything comes from pure functions of world position and a seed, so chunks meet without seams and coming back shows the
same place.

```js
const CHUNK = 200;
const CELLS = 32;
const VIEW = 4; // chunks in each direction
const SEED = Number(new URLSearchParams(location.search).get('seed') ?? 1);

function hash(x, z) {
  let h = Math.imul(x, 374761393) ^ Math.imul(z, 668265263) ^ Math.imul(SEED, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function noise(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const u = THREE.MathUtils.smoothstep(x - ix, 0, 1);
  const v = THREE.MathUtils.smoothstep(z - iz, 0, 1);
  const a = THREE.MathUtils.lerp(hash(ix, iz), hash(ix + 1, iz), u);
  const b = THREE.MathUtils.lerp(hash(ix, iz + 1), hash(ix + 1, iz + 1), u);
  return THREE.MathUtils.lerp(a, b, v);
}
/** Ground height anywhere: use it for the mesh, for collisions and for placing things. Below 0 is sea. */
function heightAt(x, z) {
  return 90 * noise(x / 400, z / 400) + 20 * noise(x / 90, z / 90) + 4 * noise(x / 20, z / 20) - 65;
}

const ground = new THREE.MeshStandardMaterial({ color: 0x6f9a5b, flatShading: true });
const chunks = new Map();

function makeChunk(cx, cz) {
  const g = new THREE.PlaneGeometry(CHUNK, CHUNK, CELLS, CELLS).rotateX(-Math.PI / 2);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) p.setY(i, heightAt(p.getX(i) + cx * CHUNK, p.getZ(i) + cz * CHUNK));
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, ground);
  mesh.position.set(cx * CHUNK, 0, cz * CHUNK);
  mesh.receiveShadow = true;
  return mesh;
}

/** Call every step: builds the nearest missing chunk (one at a time, or the game stutters) and drops far ones. */
function updateChunks(at) {
  const cx = Math.round(at.x / CHUNK);
  const cz = Math.round(at.z / CHUNK);
  let best;
  for (let dx = -VIEW; dx <= VIEW; dx++)
    for (let dz = -VIEW; dz <= VIEW; dz++) {
      const far = Math.hypot(dx, dz);
      if (far <= VIEW && !chunks.has(`${cx + dx},${cz + dz}`) && (!best || far < best.far))
        best = { dx, dz, far };
    }
  if (best) {
    const mesh = makeChunk(cx + best.dx, cz + best.dz);
    chunks.set(`${cx + best.dx},${cz + best.dz}`, mesh);
    scene.add(mesh);
  }
  for (const [key, mesh] of chunks) {
    const [x, z] = key.split(',').map(Number);
    if (Math.hypot(x - cx, z - cz) <= VIEW + 1) continue;
    scene.remove(mesh);
    mesh.geometry.dispose();
    chunks.delete(key);
  }
}
```

- Build the chunks around the start before the first frame, or the player sees the world appear.
- Hide the edge: `scene.fog = new THREE.Fog(sky, CHUNK * VIEW * 0.5, CHUNK * VIEW * 0.95)`, with the sky in the same colour
  at the horizon.
- With smooth shading, chunk borders show as lines: take each normal from `heightAt` (the slope in x and z), not from
  `computeVertexNormals`. Flat shading has no such lines.
- Trees, rocks, clouds: one `InstancedMesh` per kind and chunk, placed with `hash`. After setting matrices:
  `instanceMatrix.needsUpdate = true` and `computeBoundingSphere()`, or the whole lot vanishes at some camera angles.
- Past ~10,000 units from the start things begin to shake: shift everything (player, chunks, camera) back toward the origin.

## Speed

`renderer.info.render` gives `calls` and `triangles` for the last frame. Aim for under 200 calls and 500,000 triangles on a
laptop. Too many calls: `InstancedMesh`, or `mergeGeometries` from `three/addons/utils/BufferGeometryUtils.js`.

- `renderer.setPixelRatio(Math.min(devicePixelRatio, 2))`; one shadow light, 2048 px at most.
- Share materials and geometries; make vectors once outside the loop, not every frame.
- What leaves the scene for good needs `geometry.dispose()` (and its own material and textures too).
  `renderer.info.memory.geometries` must stop growing while flying.

## What you see, and why

| Symptom                             | Usual cause                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| Black screen, no error              | camera inside an object or facing away; no light; `render` not called; canvas 0 px high |
| An object is missing                | behind the camera, scaled 0, not added to the scene, or past `camera.far`               |
| Seen only from one side             | triangle order; `side: THREE.DoubleSide` for sails and leaves                           |
| Stripes or dots on lit surfaces     | shadow acne: raise `normalBias` a little                                                |
| Shadows cut off or blocky           | shadow camera too small, or far too large for its map                                   |
| Surfaces flicker against each other | two at the same height, or `camera.near` too small (use 0.1 to 1, not 0.001)            |
| Shaded from the wrong side          | a second light, wrong normals, or a mesh with a negative scale                          |
