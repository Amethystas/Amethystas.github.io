import './style.css';
import './drawing-font.css';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { removeRepeatedSegments } from './engineering-lines';
import { normalizeId, readModelId } from './model-id';

type Assets = { glb: string; edges: string };
type Drawing = {
  label?: string; description?: string; kind?: string; url: string; projection: number[][];
} & (Assets | { glb?: never; edges?: never });
type ModelEntry = Assets & {
  id: string; title?: string; version: string;
  paper?: string; question?: number; part?: string; note?: string;
  deflectionMM: number;
  bounds: { min: number[]; max: number[] };
  views: Record<string, Drawing>;
};
type Catalog = { models: ModelEntry[] };
type Variant = { group: THREE.Group; wires: THREE.Group };
const labels = new Map(Object.entries({ front: '主视图', left: '左视图', right: '右视图', top: '俯视图', iso: '轴测图' }));
const defaultModel = 'e25b_5';
const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <header hidden>
    <details id="picker" name="panel">
      <summary>选题</summary>
      <div id="papers" class="panel"></div>
    </details>
    <div aria-live="polite"><small id="paper"></small><div id="title"></div></div>
    <details id="info" name="panel" hidden>
      <summary>模型说明</summary>
      <div class="panel" id="note"></div>
    </details>
  </header>
  <main aria-label="模型展示">
    <div id="canvas" hidden></div><div id="lines" aria-hidden="true"></div>
    <div id="view-heading"></div>
    <img id="error-image" alt="" hidden>
  </main>
  <nav aria-label="视图方向"></nav>`;
const header = app.querySelector('header')!;
header.hidden = new URLSearchParams(location.search).get('menu') !== '1';
const picker = document.querySelector<HTMLDetailsElement>('#picker')!;
const papers = document.querySelector<HTMLDivElement>('#papers')!;
const info = document.querySelector<HTMLDetailsElement>('#info')!;
const paper = document.querySelector<HTMLElement>('#paper')!;
const title = document.querySelector<HTMLElement>('#title')!;
const note = document.querySelector<HTMLElement>('#note')!;
const nav = document.querySelector('nav')!;
const viewport = document.querySelector('main')!;
const host = document.querySelector<HTMLDivElement>('#canvas')!;
const lines = document.querySelector<HTMLDivElement>('#lines')!;
const viewHeading = document.querySelector<HTMLDivElement>('#view-heading')!;
const errorImage = document.querySelector<HTMLImageElement>('#error-image')!;
const buttons = nav.getElementsByTagName('button');
const base = new URL(import.meta.env.BASE_URL, location.href);
const embedded = document.getElementById('embedded');
const offlineFiles: Record<string, string> | undefined = embedded ? JSON.parse(embedded.textContent!) : undefined;
const target = new THREE.Vector3();
// SVG coordinates run right and down. Their cross product in reverse order
// points towards the viewer, including for oblique section planes.
function pose(drawing: Drawing) {
  const [right, down] = drawing.projection.map(row => new THREE.Vector3().fromArray(row));
  const direction = down.clone().cross(right).normalize();
  // Keep Z vertical while orbiting an axonometric view. At the top pole
  // use the drawing's up vector instead, so a drag works in both directions.
  const vertical = new THREE.Vector3(0, 0, 1);
  const up = vertical.clone().cross(direction).normalize().distanceTo(right) < 1e-6
    ? vertical : down.negate().normalize();
  return { direction, up };
}
let catalogPromise: Promise<Catalog> | undefined;
let selected: ModelEntry | undefined;
let currentView: string | null = null;
let fitHeight = 100;
let diagonal = 100;
let hasWebGL = true;
let renderer: THREE.WebGLRenderer;
let graphicsReady = false;
let camera: THREE.OrthographicCamera;
let scene: THREE.Scene;
let controls: OrbitControls;
const variants = new Map<string, Variant>();
let active: Variant | undefined;
let drawings = new Map<string, { svg: Document; heading: string }>();
let modelLoading = false;
let overlayReady = false;
let linesDirty = true;
let loadSequence = 0;
let lastURL: string | undefined;
let pendingFetch: AbortController | undefined;
let transition: {
  view: string; start: number; from: THREE.Quaternion; to: THREE.Quaternion;
  distance: number; arrived: boolean;
} | null = null;

function asset(url: string, model: ModelEntry) {
  const result = new URL(url, base);
  result.searchParams.set('v', model.version);
  return result.href;
}

function paperName(entry: ModelEntry) {
  if (entry.paper) return entry.paper;
  if (entry.id.startsWith('section-')) return '示例';
  return `${entry.id.split('_')[0].toUpperCase()} 卷`;
}

function questionName(entry: ModelEntry) {
  const number = entry.question ?? parseInt(entry.id.split('_')[1], 10);
  return entry.title || (number ? `第${number}题` : entry.id);
}

function configurePicker(models: ModelEntry[]) {
  const groups = new Map<string, ModelEntry[]>();
  for (const entry of [...models].sort((a, b) => Number(!!b.paper) - Number(!!a.paper))) {
    const name = paperName(entry);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(entry);
  }
  for (const [name, entries] of groups) {
    const group = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = name;
    group.append(summary);
    entries.sort((a, b) => (a.question ?? 0) - (b.question ?? 0) || a.id.localeCompare(b.id, 'en', { numeric: true }));
    for (const entry of entries) {
      const link = document.createElement('a');
      const url = new URL(location.href);
      url.hash = '';
      url.searchParams.delete('view');
      url.searchParams.set('id', entry.paper ? entry.id.replace('_', '') : entry.id);
      link.href = url.href;
      link.dataset.id = entry.id;
      const siblings = entry.question ? entries.filter(e => e.question === entry.question) : [];
      const part = entry.part || (siblings.length > 1 ? `模型 ${siblings.indexOf(entry) + 1}` : '');
      link.textContent = [questionName(entry), part].filter(Boolean).join(' · ');
      link.onclick = event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        picker.open = false;
        picker.querySelector('summary')!.focus();
        if (location.protocol === 'file:' && !location.search) {
          event.preventDefault();
          location.hash = entry.id;
          return;
        }
        if (location.protocol === 'file:') return;
        event.preventDefault();
        if (selected === entry) return;
        history.pushState(null, '', link.href);
        void loadFromURL();
      };
      group.append(link);
    }
    papers.append(group);
  }
}

function showQuestion(entry?: ModelEntry) {
  const link = entry && papers.querySelector<HTMLAnchorElement>(`a[data-id="${entry.id}"]`);
  papers.querySelector('[aria-current]')?.removeAttribute('aria-current');
  link?.setAttribute('aria-current', 'page');
  paper.textContent = entry ? paperName(entry) : '';
  title.textContent = link?.textContent ?? '';
  document.title = entry ? `${paper.textContent} · ${title.textContent}` : '三维模型';
  note.textContent = entry?.note?.trim() ?? '';
  info.hidden = !note.textContent;
  info.open = picker.open = false;
}

picker.ontoggle = () => {
  if (!picker.open) return;
  const current = papers.querySelector('[aria-current]');
  papers.querySelectorAll('details').forEach(group => { group.open = group.contains(current); });
  current?.scrollIntoView({ block: 'center' });
};
document.addEventListener('pointerdown', event => {
  if (!picker.contains(event.target as Node)) picker.open = false;
  if (!info.contains(event.target as Node)) info.open = false;
});
document.addEventListener('keydown', event => {
  if (event.key.toLowerCase() === 'h' && !event.repeat && !event.isComposing &&
      !event.metaKey && !event.ctrlKey && !event.altKey) {
    picker.open = info.open = false;
    header.hidden = !header.hidden;
    return;
  }
  if (event.key !== 'Escape') return;
  for (const panel of [picker, info]) if (panel.open) {
    panel.open = false;
    panel.querySelector('summary')!.focus();
  }
});

function configureButtons(entry: ModelEntry) {
  nav.replaceChildren();
  for (const [key, view] of Object.entries(entry.views)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.view = key;
    const label = (view.label ?? labels.get(key) ?? key).replace(/\s*[（(][^（）()]*[）)]/g, '').trim();
    // Only engineering designations use the supplied lettering font.
    for (const part of label.split(/([A-Z]+(?:-[A-Z]+)*)/)) {
      if (!part) continue;
      if (/^[A-Z]/.test(part)) {
        const letter = document.createElement('span');
        letter.className = 'view-letter';
        letter.textContent = part;
        button.append(letter);
      } else button.append(part);
    }
    if (view.description) button.title = view.description;
    button.onclick = () => setView(key);
    nav.append(button);
  }
}
function updateButtons() {
  const heading = currentView && !transition ? drawings.get(currentView)?.heading ?? '' : '';
  if (viewHeading.textContent !== heading) viewHeading.textContent = heading;
  Array.from(buttons).forEach(button => {
    button.disabled = !selected || modelLoading;
    button.setAttribute('aria-pressed', String(button.dataset.view === (transition?.view ?? currentView)));
  });
  if (active) {
    active.group.visible = true;
    active.wires.visible = !overlayReady;
  }
}
function invalidateLines() {
  linesDirty = true;
  if (!hasWebGL) showLines();
}
function hideLines() {
  overlayReady = false;
  lines.innerHTML = '';
  linesDirty = true;
}
function poseMatches(view: string) {
  if (!selected) return false;
  const normal = camera.position.clone().sub(controls.target).normalize();
  const right = new THREE.Vector3().crossVectors(camera.up, normal).normalize();
  const down = new THREE.Vector3().crossVectors(normal, right).negate();
  const p = selected.views[view].projection;
  // OrbitControls在极点附近保留微小偏移；同时检查方向和画面旋转。
  return right.distanceTo(new THREE.Vector3(...p[0] as [number, number, number])) < 1e-5
    && down.distanceTo(new THREE.Vector3(...p[1] as [number, number, number])) < 1e-5;
}
function showLines() {
  lines.innerHTML = '';
  lines.classList.toggle('fallback', !hasWebGL);
  if (!selected || modelLoading || !currentView || transition || (hasWebGL && !overlayReady)) return;
  const drawing = drawings.get(currentView);
  if (!drawing) return;
  const doc = drawing.svg.cloneNode(true) as Document;
  doc.querySelectorAll('.axis, .center').forEach(node => node.remove());
  if (!hasWebGL) {
    // The exam SVGs share a model coordinate system. Don't fit each
    // individual silhouette to the viewport when switching projections.
    if (selected.paper) {
      const [x, y] = selected.views[currentView].projection.map(row =>
        new THREE.Vector3().fromArray(row).dot(target));
      const side = diagonal * 1.15;
      doc.documentElement.setAttribute('viewBox', [x - side / 2, y - side / 2, side, side].join(' '));
    }
    lines.innerHTML = doc.documentElement.outerHTML;
    return;
  }
  const scale = viewport.clientHeight / fitHeight * camera.zoom;
  const p = selected.views[currentView].projection;
  const focus = controls.target.toArray();
  const x = p[0].reduce((sum, value, i) => sum + value * focus[i], 0);
  const y = p[1].reduce((sum, value, i) => sum + value * focus[i], 0);
  const view = selected.views[currentView];
  if (!view.glb) doc.querySelectorAll('rect').forEach(node => node.remove());
  doc.querySelector('.hatch')?.setAttribute('stroke-width', '.95');
  doc.querySelector('.transition')?.setAttribute('stroke-width', '.75');
  doc.querySelectorAll('path').forEach(path => path.setAttribute('vector-effect', 'non-scaling-stroke'));
  doc.querySelector('.visible')?.setAttribute('stroke-width', '1.5');
  doc.querySelectorAll('.cut-mark').forEach(mark => mark.setAttribute('stroke-width', '2'));
  doc.querySelectorAll('.arrow-shaft').forEach(shaft => shaft.setAttribute('stroke-width', '1'));
  const hidden = doc.querySelector('.hidden');
  hidden?.setAttribute('stroke-width', '.75');
  hidden?.setAttribute('stroke-dasharray', '8 5');
  hidden?.setAttribute('stroke-linecap', 'butt');
  const width = viewport.clientWidth, height = viewport.clientHeight;
  const transform = `translate(${width / 2 - x * scale} ${height / 2 - y * scale}) scale(${scale})`;
  lines.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 ${width} ${height}" fill="none" stroke="#202020"><g transform="${transform}">${doc.documentElement.innerHTML}</g></svg>`;
}
function resize() {
  if (!hasWebGL) { showLines(); return; }
  if (!graphicsReady) return;
  const width = Math.max(1, viewport.clientWidth), height = Math.max(1, viewport.clientHeight);
  const aspect = width / height;
  // One scale for the whole model, independent of the active cut or camera angle.
  fitHeight = diagonal * 1.15 * Math.max(1, 1 / aspect);
  controls.maxZoom = Math.max(1, Math.min(10, .25 * fitHeight / ((selected?.deflectionMM ?? .002) * height)));
  camera.zoom = Math.min(camera.zoom, controls.maxZoom);
  camera.left = -fitHeight * aspect / 2; camera.right = -camera.left;
  camera.top = fitHeight / 2; camera.bottom = -camera.top;
  camera.updateProjectionMatrix();
  if (renderer.domElement.clientWidth !== width || renderer.domElement.clientHeight !== height) renderer.setSize(width, height);
  invalidateLines();
}
function activateView(view: string) {
  if (!selected) return;
  currentView = view;
  if (hasWebGL) {
    const next = variants.get(selected.views[view].glb ?? selected.glb)!;
    if (active !== next) {
      if (active) active.group.visible = false;
      active = next;
    }
  }
  updateButtons();
  invalidateLines();
}

function setView(view: string, immediate = false) {
  if (!selected || modelLoading) return;
  if (!hasWebGL) { activateView(view); return; }
  hideLines();
  // A new click during rotation starts from the current rendered orientation.
  if (!transition) {
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
  }
  if (immediate) { camera.zoom = 1; controls.target.copy(target); resize(); }
  const distance = diagonal * 3 + 100;
  const { direction, up } = pose(selected.views[view]);
  const from = camera.quaternion.clone();
  const to = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().lookAt(direction, new THREE.Vector3(), up));
  // OrbitControls caches its polar axis in the constructor.
  if (!camera.up.equals(up)) {
    const { target: focus, maxZoom } = controls;
    controls.dispose();
    camera.up.copy(up);
    createControls(focus, maxZoom);
  }
  // A and B-B share the same projection. No rotation or delay is needed.
  if (immediate || from.angleTo(to) < 1e-5) {
    transition = null;
    applyRotation(to, distance);
    controls.update();
    activateView(view);
    return;
  }
  transition = { view, start: performance.now(), from, to, distance, arrived: false };
  applyRotation(from, distance);
  updateButtons();
}
function applyRotation(rotation: THREE.Quaternion, distance: number) {
  camera.quaternion.copy(rotation);
  camera.position.set(0, 0, distance).applyQuaternion(rotation).add(controls.target);
}
function animate() {
  requestAnimationFrame(animate);
  if (transition?.arrived) {
    // The previous frame showed the old solid at the final camera angle.
    // Now change the solid and its projected drawing together.
    const { view } = transition;
    transition = null;
    activateView(view);
  } else if (transition) {
    const { start, from, to, distance } = transition;
    const t = Math.min(1, (performance.now() - start) / 450);
    const s = t * t * (3 - 2 * t);
    applyRotation(from.clone().slerp(to, s), distance);
    transition.arrived = t === 1;
  }
  if (!transition) controls.update();
  const ready = !!selected && !modelLoading && !transition && currentView !== null && poseMatches(currentView);
  if (overlayReady !== ready) { overlayReady = ready; linesDirty = true; updateButtons(); }
  renderer.render(scene, camera);
  // 先渲染实体，再呈现同一相机位置的SVG。
  if (linesDirty) { showLines(); linesDirty = false; }
}
function disposeObject(object: THREE.Object3D) {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  object.traverse(node => {
    if (node instanceof THREE.Mesh || node instanceof THREE.Line) {
      geometries.add(node.geometry);
      (Array.isArray(node.material) ? node.material : [node.material]).forEach(material => materials.add(material));
    }
  });
  geometries.forEach(geometry => geometry.dispose()); materials.forEach(material => material.dispose());
}
async function fetchOK(url: string, signal?: AbortSignal) {
  if (offlineFiles) {
    const key = new URL(url).pathname.slice(base.pathname.length);
    const encoded = offlineFiles[key];
    if (!encoded) throw new Error(`离线版缺少资源: ${key}`);
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; ++i) bytes[i] = binary.charCodeAt(i);
    if (embedded?.dataset.compression === 'gzip') {
      return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')));
    }
    return new Response(bytes);
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response;
}
function clearModel() {
  variants.forEach(({ group }) => {
    scene.remove(group);
    disposeObject(group);
  });
  variants.clear();
  active = undefined;
  nav.replaceChildren();
  selected = undefined;
  showQuestion();
  transition = null;
  drawings.clear();
  currentView = null;
  modelLoading = false;
  host.hidden = true;
  errorImage.hidden = true;
  hideLines();
  updateButtons();
}

function showError(error: unknown) {
  console.error(error);
  clearModel();
  errorImage.src = new URL('invalid-model.gif', base).href;
  errorImage.hidden = false;
}

function createControls(focus: THREE.Vector3, maxZoom: number) {
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.minZoom = 1;
  controls.maxZoom = maxZoom;
  controls.target.copy(focus);
  function clearOffAxisView() {
    if (!currentView || !selected) return;
    const view = selected.views[currentView];
    if (!view.glb && !poseMatches(currentView)) {
      currentView = null;
      updateButtons();
    }
  }
  controls.addEventListener('start', () => {
    // Cancel a pending swap on manual interaction, keeping the displayed solid.
    transition = null;
    clearOffAxisView();
    hideLines();
    updateButtons();
  });
  controls.addEventListener('change', () => {
    if (transition || modelLoading || !selected) return;
    clearOffAxisView();
    invalidateLines();
  });
}

function initGraphics() {
  if (graphicsReady || !hasWebGL) return;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setClearColor(0xf5f5f5);
    host.append(renderer.domElement);
    scene = new THREE.Scene();
    camera = new THREE.OrthographicCamera(-60, 60, 50, -50, .01, 10000);
    camera.up.set(0, 0, 1);
    camera.position.set(-110, -150, 100);
    createControls(target, 10);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x83909e, 2.5));
    const light = new THREE.DirectionalLight(0xffffff, 3.2);
    light.position.set(-60, -80, 160);
    scene.add(light);
    const fill = new THREE.DirectionalLight(0xffffff, 1);
    fill.position.set(100, 80, 30);
    scene.add(fill);
    graphicsReady = true;
    resize();
    animate();
  } catch (error) {
    console.warn('WebGL不可用，改用工程视图。', error);
    controls?.dispose();
    renderer?.dispose();
    host.replaceChildren();
    hasWebGL = false;
  }
}

async function loadVariant(entry: ModelEntry, files: Assets, signal: AbortSignal): Promise<Variant> {
  const [buffer, edges]: [ArrayBuffer, number[][][]] = await Promise.all([
    fetchOK(asset(files.glb, entry), signal).then(r => r.arrayBuffer()),
    fetchOK(asset(files.edges, entry), signal).then(r => r.json()),
  ]);
  const gltf = await new GLTFLoader().parseAsync(buffer, new URL('.', asset(files.glb, entry)).href);
  const group = new THREE.Group();
  const wires = new THREE.Group();
  gltf.scene.scale.setScalar(1000);
  const materials = new Map<boolean, THREE.MeshStandardMaterial>();
  const old = new Set<THREE.Material>();
  gltf.scene.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    (Array.isArray(object.material) ? object.material : [object.material]).forEach(m => old.add(m));
    const cut = object.name === 'cut';
    if (!materials.has(cut)) {
      materials.set(cut, new THREE.MeshStandardMaterial({
        color: cut ? 0xcbdbe4 : 0xa9b1bb, metalness: cut ? .08 : .25, roughness: .48,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      }));
    }
    object.material = materials.get(cut)!;
  });
  old.forEach(m => m.dispose());
  const positions: number[] = [];
  edges.forEach(points => points.slice(1).forEach((point, i) => positions.push(...points[i], ...point)));
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  wires.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x303a46 })));
  group.add(gltf.scene, wires);
  group.visible = false;
  return { group, wires };
}

async function loadModel(entry: ModelEntry, sequence: number, signal: AbortSignal) {
  selected = entry;
  showQuestion(entry);
  modelLoading = true;
  configureButtons(entry);
  updateButtons();
  const views = Object.entries(entry.views);
  const svgResults = await Promise.all(views.map(async ([key, view]) => {
    const text = await (await fetchOK(asset(view.url, entry), signal)).text();
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'svg') {
      throw new Error(`${entry.id}: ${key} SVG无效`);
    }
    removeRepeatedSegments(doc);
    // The exporter appends the view name after the model-space arrow labels.
    // Keep the latter attached to their cutting planes and direction arrows.
    const last = Array.from(doc.querySelectorAll('text')).at(-1);
    const name = last?.textContent?.trim() ?? '';
    const direction = view.label?.includes('向') ? view.label.match(/[A-Z]/)?.[0] : undefined;
    const heading = /^([A-Z0-9]+)-\1$/.test(name) || name === direction ? name : '';
    if (heading) last?.remove();
    return [key, { svg: doc, heading }] as const;
  }));
  if (sequence !== loadSequence) return;
  drawings = new Map(svgResults);
  target.fromArray(entry.bounds.min).add(new THREE.Vector3().fromArray(entry.bounds.max)).multiplyScalar(.5);
  diagonal = new THREE.Vector3().fromArray(entry.bounds.max).sub(new THREE.Vector3().fromArray(entry.bounds.min)).length();
  initGraphics();
  if (hasWebGL) {
    const files = new Map<string, Assets>([[entry.glb, entry]]);
    for (const [, view] of views) if (view.glb) files.set(view.glb, view);
    await Promise.all(Array.from(files, async ([key, assets]) => {
      const variant = await loadVariant(entry, assets, signal);
      if (signal.aborted || sequence !== loadSequence) { disposeObject(variant.group); return; }
      variants.set(key, variant);
      scene.add(variant.group);
    }));
    if (sequence !== loadSequence) return;
    host.hidden = false;
  }
  modelLoading = false;
  const requestedView = new URLSearchParams(location.search).get('view');
  const initial = requestedView && Object.hasOwn(entry.views, requestedView)
    ? requestedView : entry.views.iso ? 'iso' : views[0][0];
  setView(initial, true);
}

async function loadFromURL() {
  // A single history step may dispatch both popstate and hashchange.
  if (lastURL === location.href) return;
  lastURL = location.href;
  const sequence = ++loadSequence;
  pendingFetch?.abort();
  clearModel();
  const requested = readModelId(location.search, location.hash);
  pendingFetch = new AbortController();
  const signal = pendingFetch.signal;
  try {
    catalogPromise ??= fetchOK(new URL('models/catalog.json', base).href)
      .then(response => response.json() as Promise<Catalog>)
      .catch(error => { catalogPromise = undefined; throw error; });
    const catalog = await catalogPromise;
    if (sequence !== loadSequence) return;
    if (!papers.childElementCount) configurePicker(catalog.models);
    const id = normalizeId(requested ?? defaultModel);
    if (!id) throw new Error(`无效题号: ${requested}`);
    const entry = catalog.models.find(model => model.id === id)
      ?? (requested === null ? catalog.models.find(model => model.id === 'section-1') : undefined);
    if (!entry) throw new Error(`未找到题目: ${id}`);
    await loadModel(entry, sequence, signal);
  } catch (error) {
    if (sequence === loadSequence && !signal.aborted) {
      pendingFetch?.abort();
      showError(error);
    }
  }
}

new ResizeObserver(resize).observe(viewport);
window.addEventListener('hashchange', () => { void loadFromURL(); });
window.addEventListener('popstate', () => { void loadFromURL(); });
void loadFromURL();
