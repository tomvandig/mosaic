const $ = id => document.getElementById(id);

/**
 * The components the tree is built out of: a node's name, its children, and the is-a link
 * that a composed tree follows. Nothing else is looked at to draw it.
 *
 * A converted building carries far more than this -- property sets, quantity sets, every
 * IFC entity and relationship -- and asking for all of it to draw a list of names meant
 * reading every one of them out of the database, packing each into the answer, and
 * parsing it again in here. None of it is on screen until a node is clicked, and that is
 * when it is now fetched.
 */
const TREE_COMPONENTS = ["core::child", "core::inherit", "core::name"];

/**
 * The components a glb has somewhere to put: the glTF namespace, plus the transform that
 * places a node and the child link that parents it.
 *
 * Everything else rides along as extension data on the node it belongs to, which for a
 * converted building is most of the file -- and none of it is drawable. Asking for only
 * these is asking for the geometry.
 */
const GEOMETRY_COMPONENTS = [
  "khronos::gltf::buffer", "khronos::gltf::bufferView", "khronos::gltf::accessor",
  "khronos::gltf::meshPrimitive", "khronos::gltf::image", "khronos::gltf::sampler",
  "khronos::gltf::texture", "khronos::gltf::material",
  "core::transform", "core::child",
  // An SVG is drawable too, though a glb has nowhere native to put one: it rides on its
  // node as extension data and is turned into geometry in here.
  "w3c::svg",
  // Not geometry, but about how geometry is drawn, so it comes with it.
  "core::edges",
];

const state = {
  tesserae: [],
  // Which tesserae are on show, and which version of each.
  shown: new Set(),
  version: new Map(),
  scene: null,
  selected: null,
  expanded: new Set(),
  // What a node carries, fetched when it is selected and kept for as long as the scene
  // it belongs to. Keyed by node id.
  components: new Map(),
  // The glb the tree was read from, kept so that redrawing costs nothing.
  glb: null,
};

function say(message, isError = false) {
  $("status").textContent = message;
  $("status").title = message;
  $("status").dataset.error = String(isError);
}

/**
 * Where the archives come from.
 *
 * Set once, when the page starts. A server sets one that asks it over http; the static
 * build sets one that holds the archives in memory and answers out of them. Everything
 * below this line asks the same four questions either way.
 */
let source = null;

/**
 * Set by `startEditing`, for `mosaic edit`: clicking the model picks a part, a handle moves
 * it, and selecting a node puts the handle on it instead of drawing that node alone.
 */
let editor = null;

/**
 * Set by `startInspecting`, for `?inspect`: clicking the model picks a part and the panel
 * beside it shows what that part carries, as tables rather than as the rows it is stored as.
 */
let inspecting = false;

/** The types of source that offer more than reading, for the parts of the UI that need it. */
const canUpload = () => typeof source?.add === "function";

/**
 * Inheritance is always resolved.
 *
 * It used to be a tick box, which meant the viewer had a setting whose only honest answer
 * was "on": a part whose geometry belongs to the type it is-a draws nothing without it,
 * and there is nothing to be learned from looking at a building with half of it missing.
 */
const compose = () => true;

/** The versions on show, as the "tessera:version" pairs the endpoints take. */
function shownVersions() {
  const pairs = [];
  for (const tessera of state.tesserae) {
    if (!state.shown.has(tessera.id)) continue;
    const versionId = state.version.get(tessera.id);
    if (versionId) pairs.push({ tesseraId: tessera.id, versionId });
  }
  return pairs;
}

// --- what the server holds -------------------------------------------------

async function loadTesserae() {
  state.tesserae = await source.tesserae();

  for (const tessera of state.tesserae) {
    // Default to the newest version, and keep a choice that is still there.
    const versions = tessera.versions.map(version => version.versionId);
    const chosen = state.version.get(tessera.id);
    if (!chosen || !versions.includes(chosen)) state.version.set(tessera.id, versions[versions.length - 1]);
  }

  drawTesserae();
}

function drawTesserae() {
  const panel = $("tesserae");
  panel.innerHTML = "";

  if (state.tesserae.length === 0) {
    panel.innerHTML = '<p class="empty">Upload a .tsr to begin.</p>';
    return;
  }

  // What a tessera on show dragged in behind it, so an import is visible as an import.
  const imported = new Map((state.scene?.imported ?? []).map(entry => [entry.tesseraId, entry]));

  for (const tessera of state.tesserae) {
    const row = document.createElement("label");
    row.className = "tessera";
    row.title = tessera.id;

    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.checked = state.shown.has(tessera.id);
    tick.onchange = () => {
      tick.checked ? state.shown.add(tessera.id) : state.shown.delete(tessera.id);
      loadScene();
    };

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = tessera.name;

    const versions = document.createElement("select");
    for (const version of tessera.versions) {
      const option = document.createElement("option");
      option.value = version.versionId;
      option.textContent = version.message || version.versionId.slice(0, 8);
      versions.append(option);
    }
    versions.value = state.version.get(tessera.id) ?? "";
    versions.onchange = event => {
      state.version.set(tessera.id, event.target.value);
      if (state.shown.has(tessera.id) || imported.has(tessera.id)) loadScene();
    };
    versions.onclick = event => event.preventDefault();

    row.append(tick, name, versions);

    if (!state.shown.has(tessera.id) && imported.has(tessera.id)) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "via import";
      badge.title = "Something on show imports this, so it is being read too";
      row.append(badge);
    }

    panel.append(row);
  }
}

// --- the tree, out of one selection over everything on show ----------------

/**
 * The glb the tree and the picture are both read from.
 *
 * The two used to be separate questions: a json scene for the hierarchy and a glb for the
 * geometry, each its own request and each its own pass over the archive. They are the same
 * question. A glb already carries the hierarchy -- that is what its nodes and their
 * children are -- so asking for it once answers both, and the bytes are parsed twice in
 * here rather than built twice over there.
 *
 * What the tree needs on top of the geometry is the names, which arrive as core::name
 * components riding in the MOSAIC_components extension. On the architectural model they
 * cost 5.2 MB against the 49.0 MB the glb was, which is the whole price of not asking a
 * second time for 64.6 MB of json.
 */
const TREE_FROM_GLB = [...GEOMETRY_COMPONENTS, "core::name"];

/** The magic and chunk type a glb starts with, as the little-endian words they are. */
const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;

/**
 * The json chunk of a glb, without a gltf loader.
 *
 * A glb is a twelve byte header and then chunks, the first of which is the document. That
 * is little enough to read here, and reading it here is what keeps the tree working on a
 * machine that cannot reach the CDN: three.js is only needed to draw.
 */
function gltfOf(bytes) {
  const view = new DataView(bytes);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error("the answer is not a glb");
  }

  const length = view.getUint32(12, true);
  if (view.getUint32(16, true) !== GLB_JSON_CHUNK) {
    throw new Error("the first chunk of a glb should be its json");
  }

  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
}

/**
 * The scene the tree draws, out of a glTF document.
 *
 * Nodes are keyed by their position in the glTF array rather than by the id of the Mosaic
 * node they came from, because composing writes a node per child relation: something held
 * by two parents is two nodes here, and drawing it twice is the point. The Mosaic id is
 * kept alongside, which is what the components panel goes on to ask about.
 */
function sceneFromGltf(gltf, versions) {
  const gltfNodes = gltf.nodes ?? [];
  const nodes = {};

  for (let index = 0; index < gltfNodes.length; index++) {
    const node = gltfNodes[index];
    const carried = node.extensions?.MOSAIC_components?.components ?? [];
    const named = carried.find(component => component.type === "core::name");

    nodes[String(index)] = {
      id: String(index),
      // The name of a glTF node is the id of the Mosaic node it was written from.
      nodeId: node.name ?? null,
      name: named?.name ?? null,
      children: (node.children ?? []).map(String),
      drawn: node.mesh !== undefined,
    };
  }

  const scene = gltf.scenes?.[gltf.scene ?? 0]?.nodes ?? [];
  const roots = scene.map(String);

  return {
    // One glb is one answer over everything on show, so the tree is one group. Which
    // tessera each node came from is not written into a glb, so a node reached across an
    // import is drawn as an ordinary child here, without the badge naming where it lives.
    versions: [{
      tesseraId: versions[0]?.tesseraId ?? null,
      versionId: versions[0]?.versionId ?? null,
      name: versions.length === 1 ? (state.tesserae.find(t => t.id === versions[0].tesseraId)?.name ?? "") : "on show",
      roots,
    }],
    imported: [],
    warnings: [],
    roots,
    nodes,
  };
}

/** The newest drawing of the scene asked for, so that something can wait for it to be shown. */
let sceneDrawn = Promise.resolve();

function loadScene() {
  sceneDrawn = drawScene();
  return sceneDrawn;
}

async function drawScene() {
  const versions = shownVersions();
  drawTesserae();

  if (versions.length === 0) {
    state.scene = null;
    state.selected = null;
    state.glb = null;
    $("export-glb").disabled = true;
    $("tree").innerHTML = '<p class="empty">Tick a tessera to show it.</p>';
    void drawComponents(null);
    $("warnings").hidden = true;
    try { (await viewer()).clear(); } catch {}
    say("");
    return;
  }

  say("reading…");
  try {
    const answered = await source.glb({
      versions,
      nodes: null,
      includeChildren: true,
      compose: compose(),
      componentTypes: TREE_FROM_GLB,
    });

    // The renderer wants a buffer it owns; a source may hand back a view onto a longer one.
    const bytes = answered.buffer.slice(
      answered.byteOffset, answered.byteOffset + answered.byteLength);
    state.glb = bytes;
    $("export-glb").disabled = false;

    state.scene = sceneFromGltf(gltfOf(bytes), versions);
    state.selected = null;
    state.components.clear();

    drawTesserae();
    drawTree();
    drawWarnings();
    void drawComponents(null);

    // The same bytes, drawn. Nothing is fetched twice.
    const drawing = await viewer();
    const summary = await drawing.show(bytes);

    say(state.scene.roots.length + " roots, " + Object.keys(state.scene.nodes).length + " nodes, "
        + (bytes.byteLength / 1048576).toFixed(1) + " MB of glb — " + summary.text);
  } catch (error) {
    say(String(error.message ?? error), true);
  }
}

function drawWarnings() {
  const panel = $("warnings");
  const warnings = state.scene?.warnings ?? [];

  panel.hidden = warnings.length === 0;
  panel.textContent = warnings.join(" · ");
}

function labelOf(node) {
  return node.name ?? (node.nodeId ? node.nodeId.slice(0, 8) + "…" : "node " + node.id);
}

function drawTree() {
  const tree = $("tree");
  tree.innerHTML = "";

  const groups = state.scene?.versions ?? [];
  if (groups.every(group => group.roots.length === 0)) {
    tree.innerHTML = '<p class="empty">Nothing in what is on show.</p>';
    return;
  }

  const draw = (id, depth, seen, from) => {
    const node = state.scene.nodes[id];
    if (!node) return document.createDocumentFragment();

    const fragment = document.createDocumentFragment();
    const row = document.createElement("div");
    row.className = "node";
    row.style.paddingLeft = 12 + depth * 14 + "px";
    row.setAttribute("aria-selected", String(state.selected === id));
    row.title = id + (node.tessera ? " · " + node.tessera : "");

    const children = node.children ?? [];
    const open = state.expanded.has(id);

    const twisty = document.createElement("span");
    twisty.className = "twisty";
    twisty.dataset.leaf = String(children.length === 0);
    twisty.textContent = open ? "▾" : "▸";
    twisty.onclick = event => {
      event.stopPropagation();
      state.expanded.has(id) ? state.expanded.delete(id) : state.expanded.add(id);
      drawTree();
    };

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = labelOf(node);

    // How many children, and nothing about how many components: the tree is read with
    // three component types, so a count of them would be a count of what was asked for
    // rather than of what the node carries. The panel says that, once it has asked.
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = children.length ? String(children.length) : "";

    row.append(twisty, name, count);

    // A node written in another tessera than the one being drawn is an import crossing.
    if (node.tessera && node.tessera !== from) {
      const badge = document.createElement("span");
      badge.className = "badge other";
      badge.textContent = node.tessera;
      row.append(badge);
    }

    row.onclick = () => select(id);
    fragment.append(row);

    // A node placed in two spots appears twice; stop if it contains itself.
    if (open && !seen.has(id)) {
      const beneath = new Set(seen).add(id);
      const kids = document.createElement("div");
      kids.className = "kids";
      for (const child of children) kids.append(draw(child, depth + 1, beneath, node.tessera ?? from));
      fragment.append(kids);
    }

    return fragment;
  };

  for (const group of groups) {
    const heading = document.createElement("div");
    heading.className = "group";
    heading.textContent = group.name;
    heading.title = group.tesseraId + " · " + group.versionId;
    tree.append(heading);

    if (group.roots.length === 0) {
      heading.insertAdjacentHTML("afterend", '<p class="empty">Nothing in this version.</p>');
      continue;
    }

    for (const root of group.roots) tree.append(draw(root, 0, new Set(), group.name));
  }
}

// --- the panels ------------------------------------------------------------

function select(id) {
  state.selected = id;
  state.expanded.add(id);
  if (editor || inspecting) {
    // The row has to be visible to be seen selected, so everything above it opens.
    for (let up = parentInScene(id); up !== null; up = parentInScene(up)) state.expanded.add(up);
    drawTree();
    drawComponents(id);
    viewer().then(drawing => {
      if (!drawing.attach(Number(id)) && editor) say("nothing drawn to move under " + labelOf(state.scene.nodes[id]));
    });
    return;
  }
  drawTree();
  drawComponents(id);
  showNode(id);
}

/** Lets go of whatever is selected: the tree, the panel and the drawing all let go. */
function deselect() {
  state.selected = null;
  drawTree();
  drawComponents(null);
  viewer().then(drawing => drawing.attach(null), () => {});
}

/** The node a scene node hangs under, or null for a root. */
function parentInScene(id) {
  for (const [candidate, node] of Object.entries(state.scene?.nodes ?? {})) {
    if (node.children.includes(id)) return candidate;
  }
  return null;
}

/**
 * Shows a node's new transform by moving what is drawn, rather than drawing everything
 * again: every place the node is drawn moves, with whatever hangs under it. Resolves with
 * whether it could; if not -- the node is not drawn, or a part is being dragged -- the
 * caller should `reload()` when it can.
 *
 * A draw still under way is waited for first. The scene is known before it is drawn, so
 * an edit that arrives during the first, slow load used to find the node in the tree but
 * nothing drawn to move, and drew the whole model a second time. Moving it once it is
 * there costs nothing.
 */
export async function moveInPlace(nodeId, value) {
  const placedAt = () => Object.values(state.scene?.nodes ?? {})
    .filter(node => node.nodeId === nodeId)
    .map(node => Number(node.id));
  if (placedAt().length === 0) return false;

  const drawing = await viewer();
  await drawing.settled();
  // The scene may have been read again while the draw was waited for.
  const indices = placedAt();
  if (indices.length === 0 || drawing.dragging()) return false;
  if (!drawing.setLocal(indices, value)) return false;

  // What the components panel holds for them is out of date now, and so is the glb the
  // drawing was made from: anything that draws again has to build it again.
  for (const index of indices) state.components.delete(String(index));
  state.glb = null;
  if (state.selected != null && indices.includes(Number(state.selected))) drawComponents(state.selected);
  return true;
}

/**
 * Shows a node's delete by taking it out of what is drawn, rather than drawing everything
 * again: every place it is drawn stops drawing its own geometry, and the tree drops it,
 * with its children hung where it was -- they are not deleted, and are drawn on where they
 * were. Resolves with whether it could; if not -- a part is being dragged -- the caller
 * should `reload()` when it can.
 *
 * As with a move, a draw still under way is waited for first: hiding from a drawing that
 * is not there yet hid nothing, and the draw then put the deleted part on screen.
 */
export async function deleteInPlace(nodeId) {
  const placedAt = () => Object.values(state.scene?.nodes ?? {})
    .filter(node => node.nodeId === nodeId)
    .map(node => node.id);
  if (placedAt().length === 0) return true; // not on show: nothing to take away

  const drawing = await viewer();
  await drawing.settled();
  const ids = placedAt();
  if (ids.length === 0) return true;
  if (drawing.dragging()) return false;
  drawing.hide(ids.map(Number));

  // The tree: each copy's children take its place in whatever held it.
  const replace = (list, id, children) => {
    const at = list.indexOf(id);
    if (at >= 0) list.splice(at, 1, ...children);
  };
  for (const id of ids) {
    const children = state.scene.nodes[id]?.children ?? [];
    for (const node of Object.values(state.scene.nodes)) replace(node.children, id, children);
    replace(state.scene.roots, id, children);
    for (const version of state.scene.versions ?? []) replace(version.roots, id, children);
    delete state.scene.nodes[id];
    state.components.delete(id);
  }
  state.glb = null;
  if (state.selected != null && ids.includes(String(state.selected))) {
    state.selected = null;
    drawComponents(null);
  }
  drawTree();
  return true;
}

/**
 * How many times a Mosaic node is placed in the scene on show.
 *
 * A node held by several parents is drawn once under each, and every one of those is the
 * same node: its transform is one value, so moving one copy moves them all.
 */
function placements(nodeId) {
  if (!nodeId) return 0;
  let count = 0;
  for (const node of Object.values(state.scene?.nodes ?? {})) if (node.nodeId === nodeId) count++;
  return count;
}

/**
 * What a click on a part selects: the part itself, or if it is placed more than once, the
 * nearest part above it placed only once -- what someone pointing at one copy means to
 * move. If everything above is shared too, the part itself.
 */
function placedOnce(id) {
  for (let at = id; at !== null; at = parentInScene(at)) {
    if (placements(state.scene.nodes[at]?.nodeId) === 1) return at;
  }
  return id;
}

/**
 * Turns the viewer into an editor: picking in 3D, and a handle to move what is picked.
 *
 * `onMoved(nodeId, transform, label)` is called when a part has been dragged, with the
 * Mosaic node it is and its new local transform. Whoever holds the archive writes it
 * there; the drawing has already moved, so nothing is rebuilt.
 *
 * `onDeleted(parentId, nodeId, label)` is called when the selected part is deleted (the
 * Delete key), with the Mosaic node it is and the node that places it, or null for a
 * root. Whoever holds the archive writes the delete, and draws again.
 *
 * Resolves with `dragging()`, which says whether a part is being dragged right now --
 * redrawing then would pull it out from under the mouse.
 */
export async function startEditing({ onMoved, onDeleted }) {
  const drawing = await viewer();
  editor = { onMoved, onDeleted };
  await drawing.enableEditing({
    onPick: index => {
      if (index === null) {
        deselect();
        return;
      }
      const picked = String(index);
      const chosen = placedOnce(picked);
      select(chosen);
      if (chosen !== picked) {
        const node = state.scene.nodes[picked];
        say(labelOf(node) + " is placed " + placements(node.nodeId) + " times, so moving it would move every one: "
          + "selected " + labelOf(state.scene.nodes[chosen]) + ", the nearest part placed once. "
          + "Select it in the tree to move all of them");
      }
    },
    onMoved: (index, transform) => {
      const node = state.scene?.nodes[String(index)];
      if (!node?.nodeId) return;
      // What the components panel holds for it is out of date now, and so is the glb.
      state.components.delete(String(index));
      state.glb = null;
      onMoved(node.nodeId, transform, labelOf(node));
      if (state.selected === String(index)) drawComponents(String(index));
      // Only the copy that was dragged moved on screen; the others follow it now.
      if (placements(node.nodeId) > 1) {
        void moveInPlace(node.nodeId, transform).then(moved => { if (!moved) void reload(); });
      }
    },
    onDelete: () => {
      if (!onDeleted || state.selected === null) return;
      const node = state.scene?.nodes[state.selected];
      if (!node?.nodeId) return;
      // A root has no parent to take it out of; deleting its components is enough there.
      const parentIndex = parentInScene(state.selected);
      const parent = parentIndex === null ? null : state.scene.nodes[parentIndex];
      deselect();
      onDeleted(parent?.nodeId ?? null, node.nodeId, labelOf(node));
    },
  });
  return { dragging: () => drawing.dragging() };
}

/**
 * Turns the viewer into an inspector, for `?inspect`: clicking the model picks a part and
 * the panel beside it -- Properties, rather than Components -- shows what the part carries
 * as tables. Nothing can be moved. Safe to call again, as choosing another example does.
 */
export async function startInspecting() {
  if (!inspecting) {
    inspecting = true;
    document.body.classList.add("inspecting");
    const heading = $("components").closest("section")?.querySelector("h2");
    if (heading) heading.textContent = "Properties";
    void drawComponents(state.selected);
  }
  const drawing = await viewer();
  drawing.enableInspecting({ onPick: index => index === null ? deselect() : select(String(index)) });
}

/**
 * Starts the view the way an example asks, once the scene is drawn: the camera framed on
 * some nodes and everything under them, and one node selected -- while parts can be picked,
 * by editing or inspecting, so that the panel beside the model shows what it carries. A
 * `zoom` above one comes that many times closer than framing all of what is named; a
 * `camera` puts it exactly where it says instead, looking from any side.
 * Nodes are named by their Mosaic id. One placed several times is framed everywhere it is,
 * and selected where it is placed first.
 */
export async function startWith(setup) {
  await sceneDrawn;
  const drawing = await viewer();
  await drawing.settled();

  const placedAt = id => Object.values(state.scene?.nodes ?? {})
    .filter(node => node.nodeId === id)
    .map(node => Number(node.id));

  if (setup.camera?.position && setup.camera?.target) drawing.lookFrom(setup.camera.position, setup.camera.target);
  else if (setup.frame?.length) drawing.frameOn(setup.frame.flatMap(placedAt), setup.zoom ?? 1);
  if (setup.select && (editor || inspecting)) {
    const [first] = placedAt(setup.select);
    if (first !== undefined) select(String(first));
  }
}

/**
 * What a node carries, read the first time it is asked for and kept afterwards.
 *
 * The tree was read with only the three component types it draws, so this is where the
 * rest of a node -- its property sets, its quantities, whatever else it was given -- is
 * read: for the one node being looked at, rather than for every node in the building
 * against the chance that one of them is clicked.
 */
async function componentsOf(id) {
  if (state.components.has(id)) return state.components.get(id);

  const versions = shownVersions();
  const node = state.scene?.nodes[id];
  if (versions.length === 0 || !node?.nodeId) return [];

  // The tree knows a node by its place in the glb; the archive knows it by its id.
  const answer = await source.scene({
    versions,
    nodes: [node.nodeId],
    includeChildren: false,
    compose: compose(),
  });
  const carried = answer.nodes?.[node.nodeId]?.components ?? [];

  state.components.set(id, carried);
  return carried;
}

async function drawComponents(id) {
  if (inspecting) return drawProperties(id);

  const node = state.scene?.nodes[id];
  const panel = $("components");
  panel.innerHTML = "";

  if (!node) {
    panel.innerHTML = '<p class="empty">Select a node.</p>';
    return;
  }

  const header = document.createElement("div");
  header.className = "component";
  header.innerHTML = '<div class="type">' + labelOf(node) + '</div><div class="ref">' + node.id + "</div>";
  if (node.tessera) {
    const where = document.createElement("div");
    where.className = "ref";
    where.textContent = "in " + node.tessera;
    header.append(where);
  }
  panel.append(header);

  const waiting = document.createElement("p");
  waiting.className = "empty";
  waiting.textContent = "reading what it carries…";
  panel.append(waiting);

  let carried;
  try {
    carried = await componentsOf(id);
  } catch (error) {
    waiting.textContent = String(error.message ?? error);
    return;
  }

  // Something else may have been clicked while that was in flight, and the panel is
  // about whatever is selected now rather than about what was selected when it was asked.
  if (state.selected !== id) return;
  waiting.remove();

  if (carried.length === 0) {
    panel.insertAdjacentHTML("beforeend", '<p class="empty">This node carries nothing.</p>');
    return;
  }

  for (const component of carried) {
    const block = document.createElement("div");
    block.className = "component";

    const type = document.createElement("div");
    type.className = "type";
    type.textContent = component.type;

    const reference = document.createElement("div");
    reference.className = "ref";
    reference.textContent = component.id + (component.index >= 0 ? " · row " + component.index : " · no value");

    block.append(type, reference);

    if (component.value !== null && component.value !== undefined) {
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(component.value, null, 2);
      block.append(pre);
    }

    panel.append(block);
  }
}

// --- the properties panel, for ?inspect ---------------------------------------
// The Components panel shows a node the way it is stored: each component, its reference
// and its row, as JSON. That is the right view for someone reading the format and the wrong
// one for someone asking what a wall is. This shows the same components as a person would
// look them up: the part's identity first, then each property set and quantity set as a
// table of its own, and the technical rest -- placement, geometry -- folded away below.

/** Component types that say how a part is drawn rather than what it is: folded by default. */
const DRAWN_WITH = /^(khronos::gltf::|w3c::svg$|core::transform$|core::edges$)/;

/** What a few well-known types are called in a heading. */
const TYPE_TITLES = {
  "core::transform": "Placement",
  "core::edges": "Edges",
  "khronos::gltf::meshPrimitive": "Mesh",
  "khronos::gltf::material": "Material",
  "w3c::svg": "SVG drawing",
};

/** What the fields of an IFC entity are called in the table. */
const ENTITY_FIELDS = {
  ifcType: "IFC class",
  globalId: "GlobalId",
  expressId: "STEP id",
  predefinedType: "Predefined type",
  objectType: "Object type",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `predefinedType` as "Predefined type", `RelAssociatesMaterial` as "Associates material". */
function humanize(key) {
  const words = String(key).replace(/^IfcRel/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const isPlain = value => value !== null && typeof value === "object" && !Array.isArray(value);

function formatNumber(value) {
  return Number.isInteger(value) ? String(value) : String(+value.toFixed(4));
}

function formatSize(characters) {
  return characters < 1024 ? characters + " characters"
    : characters < 1048576 ? (characters / 1024).toFixed(1) + " KB"
    : (characters / 1048576).toFixed(1) + " MB";
}

/**
 * A value as a cell shows it: short enough to read at a glance, and whole on hover where
 * whole is still readable. An SVG is megabytes of markup and a matrix is sixteen numbers;
 * neither is worth reading in a table, but both are worth knowing the shape of.
 */
function formatValue(value) {
  if (value === null || value === undefined || value === "") return { text: "—", kind: "none" };
  if (typeof value === "boolean") return { text: value ? "Yes" : "No", kind: value ? "yes" : "no" };
  if (typeof value === "number") return { text: formatNumber(value), kind: "num" };
  if (typeof value === "string") {
    if (UUID.test(value)) return { text: value.slice(0, 8) + "…", title: value, kind: "id" };
    if (value.length > 140) {
      return { text: value.slice(0, 100).trimEnd() + "…", note: formatSize(value.length),
               title: value.length <= 2000 ? value : undefined };
    }
    return { text: value };
  }
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(one => typeof one === "number")) {
      // A glTF matrix is column-major: row r is every fourth number from r.
      if (value.length === 16) {
        const rows = [0, 1, 2, 3].map(r => [0, 1, 2, 3].map(c => formatNumber(value[c * 4 + r])).join("  "));
        return { text: rows.join("\n"), kind: "matrix" };
      }
      if (value.length <= 4) return { text: value.map(formatNumber).join(", "), kind: "num" };
    }
    if (value.length <= 3 && value.every(one => typeof one === "string" && one.length < 40)) {
      return { text: value.join(", ") };
    }
    const json = JSON.stringify(value);
    return { text: value.length + (value.length === 1 ? " value" : " values"), kind: "none",
             title: json.length <= 2000 ? json : undefined };
  }
  const json = JSON.stringify(value);
  return { text: "{…}", kind: "none", title: json.length <= 2000 ? json : undefined };
}

/** An object as rows: nested objects open into "outer › inner" keys, two levels deep. */
function rowsOf(value, prefix = "", depth = 0) {
  if (!isPlain(value)) return [{ key: prefix || "value", value }];
  const rows = [];
  for (const [key, inner] of Object.entries(value)) {
    if (isPlain(inner) && depth < 2 && Object.keys(inner).length > 0) rows.push(...rowsOf(inner, prefix + key + " › ", depth + 1));
    else rows.push({ key: prefix + key, value: inner });
  }
  return rows;
}

/**
 * What a node carries, sorted into the groups the panel shows, in the order it shows them:
 * who it is, its property sets, its quantity sets, anything else it was given, how it is
 * related to the rest of the model, and last how it is drawn.
 */
function propertyGroups(node, carried) {
  const of = type => carried.filter(component => component.type === type);
  const entity = of("ifc4::entity")[0]?.value;
  const name = of("core::name")[0]?.id;

  const identity = [];
  if (name) identity.push({ key: "Name", value: name });
  if (isPlain(entity)) {
    for (const [key, value] of Object.entries(entity)) {
      if (key === "name" && value === name) continue;
      const label = ENTITY_FIELDS[key] ?? humanize(key);
      // A storey's elevation and the like arrive grouped, as the entity's own attributes.
      if (isPlain(value)) identity.push(...rowsOf(value, label + " › ", 1));
      else identity.push({ key: label, value });
    }
  }
  for (const inherit of of("core::inherit")) identity.push({ key: "Is a", value: inherit.id });
  const children = of("core::child").length;
  if (children > 0) identity.push({ key: "Holds", value: children + (children === 1 ? " part" : " parts") });
  identity.push({ key: "Mosaic node", value: node.nodeId });

  const groups = [{ title: "Identity", rows: identity, open: true }];

  for (const set of of("ifc4::propertySet")) {
    groups.push({
      title: set.value?.name ?? set.id, tag: "property set", open: true,
      rows: Object.entries(set.value?.properties ?? {}).map(([key, value]) => ({ key, value })),
    });
  }
  for (const set of of("ifc4::quantitySet")) {
    groups.push({
      title: set.value?.name ?? set.id, tag: "quantities", open: true,
      rows: Object.entries(set.value?.quantities ?? {})
        .map(([key, value]) => ({ key, value, unit: set.value?.kinds?.[key] })),
    });
  }

  const shown = new Set(["core::name", "core::child", "core::inherit", "ifc4::entity", "ifc4::propertySet", "ifc4::quantitySet"]);
  const rest = carried.filter(component => !shown.has(component.type));
  const relations = rest.filter(component => component.type.startsWith("ifc4::rel::"));
  const other = rest.filter(component => !component.type.startsWith("ifc4::rel::"));

  // One group per type, with every component of that type in it.
  const byType = new Map();
  for (const component of other) {
    if (!byType.has(component.type)) byType.set(component.type, []);
    byType.get(component.type).push(component);
  }
  const typed = [...byType].map(([type, components]) => {
    const placement = type === "core::transform" && Array.isArray(components[0].value?.matrix)
      && components[0].value.matrix.length === 16;
    const rows = placement
      // Where it is, read off the matrix, ahead of the matrix itself.
      ? [{ key: "position", value: components[0].value.matrix.slice(12, 15) }, { key: "matrix", value: components[0].value.matrix }]
      : components.flatMap(component => {
        const rows = component.value === null || component.value === undefined
          ? [{ key: "reference", value: component.id }]
          : rowsOf(component.value);
        // Several of one type are told apart by their reference.
        return components.length > 1 ? rows.map(row => ({ ...row, key: component.id.slice(0, 8) + " › " + row.key })) : rows;
      });
    return { title: TYPE_TITLES[type] ?? type, tag: TYPE_TITLES[type] ? type : undefined, rows, open: !DRAWN_WITH.test(type) };
  });

  groups.push(...typed.filter(group => group.open));
  if (relations.length > 0) {
    groups.push({
      title: "Relationships", open: false,
      rows: relations.map(relation => ({
        key: humanize(relation.value?.ifcType ?? relation.type.slice("ifc4::rel::".length)),
        value: relation.value?.name ?? relation.value?.globalId ?? relation.id,
      })),
    });
  }
  groups.push(...typed.filter(group => !group.open));
  return groups;
}

/** What kind of thing a node is, for the chip over its name. */
function kindOf(carried) {
  const entity = carried.find(component => component.type === "ifc4::entity")?.value;
  if (entity?.ifcType) return entity.ifcType;
  if (carried.some(component => component.type === "w3c::svg")) return "SVG drawing";
  if (carried.some(component => component.type === "khronos::gltf::meshPrimitive")) return "glTF mesh";
  if (carried.some(component => component.type === "core::child")) return "Group";
  return "Node";
}

const element = (tag, className, text) => {
  const made = document.createElement(tag);
  if (className) made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
};

async function drawProperties(id) {
  const node = state.scene?.nodes[id];
  const panel = $("components");
  panel.innerHTML = "";

  if (!node) {
    const hint = element("div", "props-hint");
    hint.innerHTML = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M5 3.5l13 6.2-5.6 1.7 3.6 6.3-2.4 1.4-3.6-6.3L5.8 17z" '
      + 'fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    hint.append(element("p", "props-hint-main", "Click a part of the model to see what it carries."),
                element("p", "props-hint-keys", "↑ selects what holds it · Esc lets go"));
    panel.append(hint);
    return;
  }

  const head = element("div", "props-head");
  const kind = element("span", "props-kind", "…");
  head.append(kind, element("div", "props-title", labelOf(node)));

  // Which file the part came from, where the source can say: the point of an example that
  // brings several together.
  const files = typeof source?.archivesWriting === "function" && node.nodeId ? source.archivesWriting(node.nodeId) : [];
  if (files.length > 0) {
    const from = element("div", "props-from");
    from.title = files.length > 1
      ? "Written in each of these archives: the first beneath, the others layered over it"
      : "The archive this part is written in";
    from.append(element("span", "", "from"));
    for (const file of files) from.append(element("span", "props-file", file));
    head.append(from);
  }

  // A click lands on the smallest thing drawn, which in a converted building is often a
  // piece of geometry under the element rather than the element: what it is part of is
  // one click away, as ↑ is one key away.
  const parentId = parentInScene(id);
  if (parentId !== null && state.scene.nodes[parentId]) {
    const up = element("button", "props-parent");
    up.type = "button";
    up.title = "Select what holds it (↑)";
    up.append(element("span", "props-parent-arrow", "↑"), "part of ",
              element("span", "props-parent-name", labelOf(state.scene.nodes[parentId])));
    up.onclick = () => select(parentId);
    head.append(up);
  }
  panel.append(head);

  const waiting = element("p", "empty", "reading what it carries…");
  panel.append(waiting);

  let carried;
  try {
    carried = await componentsOf(id);
  } catch (error) {
    waiting.textContent = String(error.message ?? error);
    return;
  }
  // As in the Components panel: what is selected now, not what was when this was asked.
  if (state.selected !== id) return;
  waiting.remove();

  kind.textContent = kindOf(carried);
  if (carried.length === 0) {
    panel.append(element("p", "empty", "This part carries nothing."));
    return;
  }

  const groups = propertyGroups(node, carried);
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);

  const bar = element("div", "props-filter");
  const filter = element("input");
  filter.type = "search";
  filter.placeholder = "Filter " + total + " properties";
  filter.setAttribute("aria-label", "Filter properties");
  bar.append(filter);
  panel.append(bar);

  const list = element("div", "props-groups");
  for (const group of groups) {
    const details = element("details", "props-group");
    details.open = group.open;
    details.dataset.open = String(group.open);

    const summary = element("summary");
    summary.append(element("span", "props-group-title", group.title));
    if (group.tag) summary.append(element("span", "props-tag", group.tag));
    summary.append(element("span", "props-count", String(group.rows.length)));
    details.append(summary);

    const table = element("table", "props-table");
    const body = element("tbody");
    for (const row of group.rows) {
      const tr = element("tr");
      const th = element("th", "", row.key);
      th.scope = "row";
      th.title = row.key;
      const shown = formatValue(row.value);
      const td = element("td", shown.kind ? "v-" + shown.kind : "");
      td.append(element("span", "", shown.text));
      if (shown.title) td.title = shown.title;
      if (shown.note) td.append(element("span", "props-unit", shown.note));
      if (row.unit) td.append(element("span", "props-unit", String(row.unit).toLowerCase()));
      tr.append(th, td);
      body.append(tr);
    }
    table.append(body);
    details.append(table);
    list.append(details);
  }
  const nothing = element("p", "empty", "Nothing matches.");
  nothing.hidden = true;
  list.append(nothing);
  panel.append(list);

  // Filtering opens every group with a match and hides the rest; clearing it puts each
  // group back the way it started.
  filter.addEventListener("input", () => {
    const wanted = filter.value.trim().toLowerCase();
    let matches = 0;
    for (const details of list.querySelectorAll(".props-group")) {
      let shown = 0;
      for (const tr of details.querySelectorAll("tr")) {
        const hit = !wanted || tr.textContent.toLowerCase().includes(wanted)
          || details.querySelector(".props-group-title").textContent.toLowerCase().includes(wanted);
        tr.hidden = !hit;
        if (hit) shown++;
      }
      details.hidden = shown === 0;
      details.open = wanted ? shown > 0 : details.dataset.open === "true";
      matches += shown;
    }
    nothing.hidden = matches > 0;
  });
}

/**
 * One node on its own, asked for through the API's own nodes endpoint.
 *
 * Everything on show is already drawn, so this is for narrowing to one part of it. It is
 * a fresh selection rather than a filter of what is loaded: the answer follows the
 * version's imports, so whatever the node points at comes with it.
 */
async function showNode(id) {
  const node = state.scene?.nodes[id];
  const [version] = shownVersions();
  if (!node?.nodeId || !version) return;

  await intoViewer(
    "asking the api for " + labelOf(node) + "…",
    source.glb({
      versions: [version],
      nodes: [node.nodeId],
      includeChildren: true,
      compose: compose(),
      componentTypes: GEOMETRY_COMPONENTS,
    }));
}

/**
 * Everything on show, again.
 *
 * The bytes are the ones the tree was read from, so this asks for nothing: it draws what
 * is already here, which is what "everything" means once a node has been looked at alone.
 */
async function showEverything() {
  // Moved since it was drawn, so the bytes have to be built again.
  if (!state.glb) return reload();

  say("drawing " + (state.glb.byteLength / 1048576).toFixed(1) + " MB of glb…");
  try {
    const summary = await (await viewer()).show(state.glb);
    say(Object.keys(state.scene?.nodes ?? {}).length + " nodes — " + summary.text);
  } catch (error) {
    say(String(error.message ?? error), true);
  }
}

// --- the 3D view ------------------------------------------------------------

/**
 * three.js, fetched the first time something is drawn.
 *
 * It is a dynamic import rather than a static one so that a machine with no internet
 * still gets the tree, the components and the uploads: only this panel goes dark, and it
 * says why. The specifiers resolve through the import map in the head.
 *
 * What is kept is the promise, not what it resolves to. The first draw and the editor both
 * ask for the stage while three.js is still on its way -- the editor some 300 ms later,
 * once it has heard from the other tabs -- and on a cold cache the import takes longer
 * than that. Keeping the result instead let both of them find nothing kept and build a
 * stage each, on the same canvas: two renderers sharing one GL context, two cameras and
 * two render loops, the model drawn in one and the editing handle in the other. Whichever
 * rendered last that frame was what showed, so the view jumped between them.
 */
let stage = null;

function viewer() {
  // A failed import is not kept, so the next ask tries again.
  stage ??= loadStage().catch(error => { stage = null; throw error; });
  return stage;
}

async function loadStage() {
  let parts;
  try {
    parts = await Promise.all([
      import("three"),
      import("three/addons/controls/OrbitControls.js"),
      import("three/addons/loaders/GLTFLoader.js"),
      import("three/addons/environments/RoomEnvironment.js"),
      import("three/addons/utils/BufferGeometryUtils.js"),
      import("three/addons/loaders/SVGLoader.js"),
    ]);
  } catch (error) {
    throw new Error("the 3D view needs three.js from the CDN, which did not load: "
                    + (error.message ?? error));
  }

  return build(...parts);
}

function build(THREE, orbit, gltf, environment, utils, svg) {
  const canvas = $("viewer");

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  // A converted building is nearly all white surfaces -- the architectural model's two
  // materials are #f6f7f4 and #94979c, both fully rough. Under a neutral curve everything
  // facing the light lands on the ceiling of the range at once and the model reads as a
  // silhouette. AgX rolls the highlights off instead of clipping them, which is what keeps
  // a white wall in sun distinguishable from a white wall in shade.
  renderer.toneMapping = THREE.AgXToneMapping ?? THREE.NeutralToneMapping ?? THREE.ACESFilmicToneMapping;
  // Against a dark panel the model had to be bright to be seen. Against paper the opposite
  // holds: a white building lit to the top of the range is the same value as the page it
  // sits on. Exposed down, the lit faces land clearly under the paper and the shadows have
  // somewhere to go.
  renderer.toneMappingExposure = 0.82;

  // Shadows are the one per-frame cost this renderer takes on, and they buy the most: with
  // no cast shadow a floor slab and the floor below it are the same white. The scene draws
  // in a couple of dozen calls, so the depth pass is a couple of dozen more, and only on a
  // frame that redraws at all.
  renderer.shadowMap.enabled = true;
  // PCF is the soft kind: since three r185 it samples a small disc around each point, as
  // wide as the light's shadow radius, which is where the softness is set (see the key).
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // A shadow is only as dark as the light that fills it, so most of the strength comes
  // from the rig below. What the map itself decides is how sharp the edge is.
  renderer.shadowMap.autoUpdate = true;

  const scene = new THREE.Scene();

  // The same paper the page is on. It is read off the stylesheet rather than written
  // twice, so the panel and the page cannot drift apart.
  const paper = getComputedStyle(document.documentElement).getPropertyValue("--stage").trim();
  scene.background = new THREE.Color(paper || "#efe9dc");

  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);

  const controls = new orbit.OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  // Image-based lighting, generated once. It is what gives the PBR materials somewhere to
  // reflect, and unlike a shadow map it costs nothing per frame -- which is the trade this
  // renderer makes throughout: pay at load, not at 60 Hz.
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new environment.RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  // The environment lights every face equally, which is what makes an unlit model legible
  // and also what makes it flat: with nothing but ambient light a wall, the roof above it
  // and the slab below are the same value. It is turned down to a fill, and the shape comes
  // from the key light instead.
  //
  // How dark a shadow goes is decided here rather than in the shadow map: a shadow is the
  // absence of the key, so what is left in it is whatever the fill puts there. These are
  // set low against a strong key for that reason.
  scene.environmentIntensity = 0.22;

  // Warm key, cool fill, which is the oldest trick there is for reading form: the two sides
  // of an edge differ in hue as well as in brightness, so the edge survives even where the
  // brightness has nowhere left to go. Against paper the cool fill also keeps the shadows
  // from going muddy -- they read as blue-grey rather than as dirt.
  const key = new THREE.DirectionalLight(0xfff1dc, 3.4);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  // How far the shadow's edge is spread, in texels of the map. A map this fine draws a
  // pencil line at the default of one; a few texels reads as daylight rather than a spot.
  key.shadow.radius = 3;
  key.shadow.bias = -0.0004;
  scene.add(key, key.target);

  /**
   * The ground, which is there to catch shadows and for nothing else.
   *
   * A lit material cannot be the same colour as the background, however carefully the
   * colour is copied across: what a MeshStandardMaterial draws is its colour times the
   * light falling on it, and with a key light at three and a half that lands nowhere near
   * the paper it was meant to match. A ShadowMaterial draws only the shadow and is clear
   * everywhere else, so what shows through it is the background itself -- the right colour
   * by construction rather than by agreement, and it stays right if the paper changes.
   *
   * Where it sits is decided in look(), with the model, because a floor eleven storeys up
   * and a helmet on the origin do not share a ground.
   */
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    // It may lie on a drawing -- a map the model stands on -- and a drawing is unlit, so it
    // shows no shadow of its own. Pulled towards the camera in depth, the ground's shadow
    // draws over the drawing rather than flickering through it, from any distance.
    new THREE.ShadowMaterial({ opacity: 0.28, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 }));

  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  // After everything else see-through, a translucent sea included, so a shadow is not
  // washed out by what it falls on.
  ground.renderOrder = 1;
  scene.add(ground);

  scene.add(new THREE.HemisphereLight(0xcfe0f2, 0x9a8f7d, 0.34));

  // The model lives in here, so emptying it cannot take the lights with it.
  const content = new THREE.Group();
  scene.add(content);

  const loader = new gltf.GLTFLoader();
  const svgLoader = new svg.SVGLoader();

  /**
   * How far two faces have to turn away from each other before the line between them is
   * drawn. A drawing shows the edges of things, not the triangles they are made of: a flat
   * wall is one surface however it was tessellated, and only where it turns -- a corner, a
   * reveal, the lip of a slab -- is there a line to draw.
   */
  const EDGE_ANGLE = 30;

  /**
   * Past this many placed segments the edges are left off.
   *
   * Edges are computed once per distinct geometry but drawn once per placement, so a file
   * that points many nodes at one mesh multiplies them: the electrical model's 332,602
   * distinct segments become 6,478,240 placed ones, which is 148 MB of lines wrapped around
   * 28 MB of building. Below the budget they are worth their weight; above it the drawing
   * costs more than the thing it is drawn on, and the model is better off without.
   */
  const EDGE_BUDGET = 4000000;

  /** Dark grey rather than black: a line that reads as drawn rather than as a hole. */
  const EDGE_COLOUR = 0x5f5a54;

  // --- ambient occlusion ----------------------------------------------------
  // A key light separates surfaces that face different ways, and a converted building is
  // mostly surfaces that face the same way: one wall of a stairwell is the same white as
  // the wall opposite. What tells them apart is how enclosed they are, which is what
  // occlusion measures -- the crease where a slab meets a wall goes dark, the open face
  // stays light, and the model reads as having an inside.

  // --- drawing only when something moved ------------------------------------
  // The old element rotated the model forever, so it redrew sixty times a second whether
  // or not anything had changed. Nothing here draws until it has to.
  let pending = true;
  // What the last model came to, kept for the readout. The renderer's own count includes
  // the shadow pass, which draws the whole scene a second time, so reading it would say a
  // building of thirty-one batches took sixty-two draws.
  let drawn = 0;
  let triangles = 0;
  const invalidate = () => { pending = true; };
  controls.addEventListener("change", invalidate);

  function frame() {
    requestAnimationFrame(frame);
    controls.update();
    if (!pending) return;
    pending = false;

    renderer.render(scene, camera);

    // The count includes the depth pass and the fullscreen passes, so what is reported is
    // the geometry: one draw per batch, which is the number worth watching.
    $("stats").textContent = drawn + (drawn === 1 ? " draw · " : " draws · ")
      + triangles.toLocaleString() + " triangles";
  }

  function resize() {
    const box = canvas.parentElement.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;

    renderer.setSize(box.width, box.height, false);
    camera.aspect = box.width / box.height;
    camera.updateProjectionMatrix();
    invalidate();
  }
  new ResizeObserver(resize).observe(canvas.parentElement);
  resize();
  frame();

  // --- what is on screen now -------------------------------------------------

  function release(object) {
    object.traverse(one => {
      // A batch owns more than its geometry: the instance matrices live in a texture of
      // their own, megabytes of it on a building, and disposing the geometry alone would
      // leave that behind on every reload.
      if (one.isBatchedMesh) one.dispose();
      if (one.geometry) one.geometry.dispose();
      for (const material of [].concat(one.material ?? [])) {
        for (const value of Object.values(material)) {
          if (value && value.isTexture) value.dispose();
        }
        material.dispose();
      }
    });
  }

  function clear() {
    for (const child of [...content.children]) {
      content.remove(child);
      release(child);
    }
    invalidate();
  }

  /**
   * Keeps alpha-masked geometry from vanishing into the distance.
   *
   * Leaves are not modelled leaf by leaf: a tree is a few dozen cards, each with a picture
   * of leaves and an alpha channel saying which parts of the card are there. The card is
   * drawn where the alpha is above a threshold and discarded where it is not.
   *
   * That threshold is what breaks when the camera pulls back. A minified texture is read
   * from a mip level, and a mip level is an average -- of a card that is mostly empty, so
   * its alpha averages down. The tree here is cut at 0.514, which the averages fall under
   * within a few steps, and then every fragment of every card is discarded at once: the
   * leaves do not thin out with distance, they disappear between one zoom and the next.
   *
   * So the cut is lowered, which keeps the cards alive as they average down, and coverage
   * is left to the multisampling instead: alphaToCoverage turns the alpha into how much of
   * the pixel the card covers, which is the honest answer and fades rather than pops. It
   * needs the multisampled buffer the canvas already has.
   */
  function foliage(material) {
    if (!material || !(material.alphaTest > 0)) return;

    material.alphaTest = Math.min(material.alphaTest, 0.15);
    material.alphaToCoverage = true;
    material.needsUpdate = true;

    // While here: a leaf card seen edge on is exactly the case anisotropy is for.
    const map = material.map;
    if (map && map.anisotropy < 4) {
      map.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
      map.needsUpdate = true;
    }
  }

  /**
   * Whether this node's geometry should be edged.
   *
   * The answer can be given on the node itself or on anything above it, so one component
   * on a model covers the whole of it rather than every mesh inside it. The nearest answer
   * wins, which lets a model say no and one part of it say yes again.
   */
  function wantsEdges(object) {
    for (let at = object; at; at = at.parent) {
      const carried = at.userData?.gltfExtensions?.MOSAIC_components?.components ?? [];
      const said = carried.find(component => component.type === "core::edges");
      if (said) return said.value?.draw !== false;
    }
    return true;
  }

  /**
   * The drawings a node carries, as geometry.
   *
   * An SVG arrives whole, as the markup it was written as, because that is what it is --
   * a description of a drawing rather than a mesh taken apart into buffers. Turning it
   * into triangles is this renderer's business and nobody else's, so it happens here, at
   * the last moment, with three's own reader.
   *
   * SVG counts y downwards and a scene counts it up, so the whole thing is flipped once
   * rather than every path being corrected.
   */
  function drawingsOn(object) {
    const carried = object.userData?.gltfExtensions?.MOSAIC_components?.components ?? [];
    const drawings = carried.filter(component => component.type === "w3c::svg" && component.value?.svg);
    if (drawings.length === 0) return null;

    // Everything of one colour is gathered and merged, for the same reason the meshes are:
    // a real drawing is not a handful of shapes. A floor plan of this building is 56,798
    // paths, which one mesh apiece makes 77,259 draw calls -- and it is 38 colours, which
    // merged makes 38. What a drawing has a lot of is paths, not palettes.
    const groups = new Map();

    const gather = (geometry, colour, opacity) => {
      if (!geometry || !geometry.attributes.position || geometry.attributes.position.count === 0) return;

      // Merging needs one attribute layout, so what could not merge is kept apart.
      const layout = Object.keys(geometry.attributes).sort().join(",");
      const key = colour.getHexString() + "|" + opacity.toFixed(3) + "|" + layout
        + "|" + (geometry.index ? "indexed" : "flat");

      let group = groups.get(key);
      if (!group) {
        group = { colour, opacity, pieces: [] };
        groups.set(key, group);
      }
      group.pieces.push(geometry);
    };

    for (const drawing of drawings) {
      let parsed;
      try {
        parsed = svgLoader.parse(drawing.value.svg);
      } catch (error) {
        // A drawing that will not parse is one drawing, not the whole model: it is said
        // once and the rest of the file is still worth showing.
        console.warn("mosaic: an svg on " + (object.name ?? "a node") + " could not be read:",
                     error.message ?? error);
        continue;
      }

      for (const path of parsed.paths) {
        // A fill and a stroke are different drawings of the same path; both are wanted.
        const style = path.userData?.style ?? {};

        if (style.fill !== undefined && style.fill !== "none") {
          // A path makes its own shapes, holes and fill rule included, since three r185.
          for (const shape of path.toShapes()) {
            gather(new THREE.ShapeGeometry(shape), path.color, style.fillOpacity ?? 1);
          }
        }

        if (style.stroke !== undefined && style.stroke !== "none") {
          const colour = new THREE.Color().setStyle(style.stroke);
          for (const piece of path.subPaths) {
            gather(svg.SVGLoader.pointsToStroke(piece.getPoints(), style), colour, style.strokeOpacity ?? 1);
          }
        }
      }
    }

    const group = new THREE.Group();

    for (const { colour, opacity, pieces } of groups.values()) {
      const merged = pieces.length === 1 ? pieces[0] : utils.mergeGeometries(pieces);
      if (!merged) continue;
      if (pieces.length > 1) for (const piece of pieces) piece.dispose();

      group.add(new THREE.Mesh(merged, new THREE.MeshBasicMaterial({
        color: colour,
        side: THREE.DoubleSide,
        // A drawing is a drawing: it is the colour it says it is, not the colour the
        // lighting would make of it.
        toneMapped: false,
        transparent: opacity < 1,
        opacity,
      })));
    }

    if (group.children.length === 0) return null;

    // Flipped, then placed where its node is.
    group.scale.y = -1;
    group.applyMatrix4(object.matrixWorld);
    group.userData.drawing = true;

    return group;
  }

  /**
   * The whole file rebuilt as one batch per material.
   *
   * This is the change that matters for a big model. A converted building arrives as tens
   * of thousands of separate meshes -- 79,193 of them in the electrical model -- and every
   * one is a draw call, which is what a browser actually chokes on; the triangles are few
   * enough by comparison that the GPU would not notice them.
   *
   * The obvious fix is to merge everything sharing a material into one buffer, and it is a
   * trap on these files. They point many nodes at one mesh -- 79,193 placements of 8,776
   * geometries -- so baking every placement into its own copy turns 28 MB of geometry into
   * 760 MB. A BatchedMesh holds each distinct geometry once and each placement as a matrix
   * instead: the same seventeen draw calls, still 28 MB.
   *
   * It raycasts per instance too, so picking a node out of the picture stays possible,
   * which merging would have taken away.
   */
  function collapse(root) {
    root.updateMatrixWorld(true);

    // A batch holds one material and one attribute layout, so what could not share one is
    // keyed apart rather than attempted and caught.
    const groups = new Map();
    const awkward = [];
    let instances = 0;

    // A drawing hangs off a node that carries no mesh at all, so this pass is its own.
    const drawings = [];
    root.updateMatrixWorld(true);
    root.traverse(object => {
      const drawn = drawingsOn(object);
      if (!drawn) return;
      drawings.push(drawn);
      // Kept against its node, so a click on the drawing picks the node that carries it.
      const index = placed3d.nodeOf(object, false);
      if (index === null) return;
      drawn.userData.node = index;
      placed3d.drawings.set(index, drawn);
    });

    root.traverse(object => {
      if (!object.isMesh || !object.geometry) return;
      instances++;

      if (object.isSkinnedMesh || object.morphTargetInfluences || Array.isArray(object.material)) {
        awkward.push(object);
        return;
      }

      const attributes = Object.keys(object.geometry.attributes).sort().join(",");
      const key = object.material.uuid + "|" + attributes + "|" + (object.geometry.index ? "indexed" : "flat");

      let group = groups.get(key);
      if (!group) {
        group = { material: object.material, meshes: [] };
        groups.set(key, group);
      }
      group.meshes.push(object);
    });

    const out = new THREE.Group();

    for (const group of groups.values()) {
      // A batch is told up front how much it will hold, and that is the size of the
      // distinct geometries rather than the size of every placement of them.
      const distinct = new Map();
      let vertices = 0;
      let indices = 0;

      for (const mesh of group.meshes) {
        if (distinct.has(mesh.geometry.uuid)) continue;
        distinct.set(mesh.geometry.uuid, mesh.geometry);
        vertices += mesh.geometry.attributes.position.count;
        indices += mesh.geometry.index ? mesh.geometry.index.count : 0;
      }

      try {
        const batch = new THREE.BatchedMesh(group.meshes.length, vertices, indices, group.material);

        const ids = new Map();
        for (const [uuid, geometry] of distinct) ids.set(uuid, batch.addGeometry(geometry));
        for (const mesh of group.meshes) {
          const instance = batch.addInstance(ids.get(mesh.geometry.uuid));
          batch.setMatrixAt(instance, mesh.matrixWorld);
          placed3d.register(mesh, batch, instance);
        }

        // Culling every instance is javascript that runs on each frame the camera moves,
        // and it buys back less than it costs when the whole building is usually in shot.
        // The batch as a whole is still culled, on the bounds computed below.
        batch.perObjectFrustumCulled = false;
        batch.sortObjects = group.material.transparent === true;

        batch.computeBoundingBox();
        batch.computeBoundingSphere();

        // A building shadows itself: the slab over a room, the fin beside a window. There
        // is nothing else in the scene for it to fall on.
        batch.castShadow = true;
        batch.receiveShadow = true;

        out.add(batch);
      } catch (error) {
        // A batch that refuses is one this file does not fit. Drawing those meshes one at
        // a time is slow; dropping them would be wrong.
        for (const mesh of group.meshes) {
          const one = new THREE.Mesh(mesh.geometry.clone().applyMatrix4(mesh.matrixWorld), mesh.material);
          one.castShadow = true;
          one.receiveShadow = true;
          out.add(one);
        }
      }
    }

    for (const mesh of awkward) {
      const one = new THREE.Mesh(mesh.geometry.clone().applyMatrix4(mesh.matrixWorld), mesh.material);
      one.castShadow = true;
      one.receiveShadow = true;
      for (const material of [].concat(one.material ?? [])) foliage(material);
      out.add(one);
    }

    for (const drawing of drawings) out.add(drawing);

    // --- the edges ----------------------------------------------------------
    // Computed per distinct geometry and then placed, which is the same economy the batches
    // make: the same box seen nine times is one set of edges and nine placements of it.
    const edgesOf = new Map();
    let placed = 0;

    // Only what asked to be edged. A geometry shared between a node that wants edges and
    // one that does not is still computed once; what differs is how often it is placed.
    const toEdge = [...groups.values()].flatMap(group => group.meshes).concat(awkward)
      .filter(wantsEdges);

    for (const mesh of toEdge) {
      let edges = edgesOf.get(mesh.geometry.uuid);
      if (edges === undefined) {
        edges = new THREE.EdgesGeometry(mesh.geometry, EDGE_ANGLE);
        edgesOf.set(mesh.geometry.uuid, edges);
      }
      placed += edges.attributes.position.count / 2;
    }

    let drawnEdges = 0;
    if (placed > 0 && placed <= EDGE_BUDGET) {
      const baked = [];
      // Where each part's lines sit in the merged buffer, so moving the part can move them.
      const ranges = [];
      let offset = 0;
      for (const mesh of toEdge) {
        const edges = edgesOf.get(mesh.geometry.uuid);
        if (!edges || edges.attributes.position.count === 0) continue;
        const count = edges.attributes.position.count;
        baked.push(edges.clone().applyMatrix4(mesh.matrixWorld));
        const index = placed3d.drawnMeshes.has(mesh) ? placed3d.nodeOf(mesh) : null;
        if (index !== null) ranges.push({ index, start: offset, count });
        offset += count;
      }

      // One buffer for every line in the model, so the whole drawing is a single call.
      const merged = baked.length === 1 ? baked[0] : utils.mergeGeometries(baked);
      if (baked.length > 1) for (const one of baked) one.dispose();

      if (merged) {
        const lines = new THREE.LineSegments(merged, new THREE.LineBasicMaterial({
          color: EDGE_COLOUR,
          // Not tone mapped: the line is a drawn mark at a chosen weight, and it should be
          // that weight whatever the exposure is doing to the surfaces underneath it.
          toneMapped: false,
        }));
        lines.frustumCulled = false;
        out.add(lines);
        placed3d.lines = lines;
        for (const range of ranges) {
          if (!placed3d.edges.has(range.index)) placed3d.edges.set(range.index, []);
          placed3d.edges.get(range.index).push(range);
        }
        drawnEdges = Math.round(merged.attributes.position.count / 2);
      }
    }

    for (const edges of edgesOf.values()) edges.dispose();

    // The faces are pushed back a hair so the lines sit on them rather than fight them.
    for (const group of groups.values()) {
      group.material.polygonOffset = true;
      group.material.polygonOffsetFactor = 1;
      group.material.polygonOffsetUnits = 1;
      foliage(group.material);
    }

    // A batch copies what it is handed and everything else here was cloned, so the file's
    // own buffers are finished with.
    root.traverse(object => { if (object.isMesh && object.geometry) object.geometry.dispose(); });

    // Counted here, where the instances are still to hand: a batch draws its geometry once
    // per placement, which is not something the object can be asked afterwards.
    let drawnTriangles = 0;
    for (const group of groups.values()) {
      for (const mesh of group.meshes) {
        const geometry = mesh.geometry;
        const count = geometry.index ? geometry.index.count : (geometry.attributes.position?.count ?? 0);
        drawnTriangles += count / 3;
      }
    }

    // A drawing is triangles too, once it has been turned into some: they are counted
    // here rather than left out, or the card would call a floor plan empty.
    for (const drawing of drawings) {
      drawing.traverse(one => {
        if (!one.isMesh || !one.geometry) return;
        const geometry = one.geometry;
        const count = geometry.index ? geometry.index.count : (geometry.attributes.position?.count ?? 0);
        drawnTriangles += count / 3;
      });
    }

    out.userData.triangles = Math.round(drawnTriangles);
    out.userData.summary = instances.toLocaleString() + " meshes in " + out.children.length
      + (out.children.length === 1 ? " draw" : " draws")
      + (drawnEdges > 0 ? " · " + drawnEdges.toLocaleString() + " edges"
         : placed > EDGE_BUDGET ? " · edges left off, " + Math.round(placed).toLocaleString() + " is too many"
         : "")
      + (drawings.length > 0
         ? " · " + drawings.length + (drawings.length === 1 ? " drawing" : " drawings")
         : "");

    return out;
  }

  /** Puts the camera where the whole model is in shot, and the clip planes around it. */
  function look(at) {
    // A batch carries its own bounds: its buffers hold each distinct geometry once, at the
    // origin, so measuring it the ordinary way would measure the wrong shape entirely.
    // Everything else here had its world matrix baked in, so its geometry is already
    // where it belongs.
    const box = new THREE.Box3();
    // What stands up -- everything but the drawings -- and the drawings that lie flat.
    const solid = new THREE.Box3();
    const flat = [];
    at.updateMatrixWorld(true);

    at.traverse(object => {
      if (object.userData?.drawing) {
        const drawn = new THREE.Box3();
        object.traverse(part => {
          if (!part.isMesh || !part.geometry) return;
          part.geometry.computeBoundingBox();
          drawn.union(part.geometry.boundingBox.clone().applyMatrix4(part.matrixWorld));
        });
        if (drawn.isEmpty()) return;
        box.union(drawn);
        const size = drawn.getSize(new THREE.Vector3());
        if (size.y <= Math.max(size.x, size.z) * 1e-6) flat.push(drawn);
      } else if (object.isBatchedMesh) {
        if (object.boundingBox) {
          box.union(object.boundingBox);
          solid.union(object.boundingBox);
        }
      } else if (object.isMesh && object.geometry && !inDrawing(object)) {
        object.geometry.computeBoundingBox();
        // Through the object's own matrix, which is identity for anything whose placement
        // was baked in.
        const bounds = object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld);
        box.union(bounds);
        solid.union(bounds);
      }
    });

    if (box.isEmpty()) return;

    // The ground is what the model stands on: a drawing laid flat under it -- a plan on its
    // floor, a map at sea level -- or, with none, the bottom of the model.
    const under = solid.isEmpty() ? box : solid;
    const level = flat.length > 0 ? Math.min(...flat.map(drawn => drawn.min.y)) : under.min.y;

    // The light is on what casts a shadow. A map is flat and can be kilometres wider than
    // the model on it, and a shadow stretched over all of that would be a blur.
    lightAround(under, level);
    everything = box;
    aimAt(box);
  }

  /** All that is drawn, as last measured: how far away the far clip plane has to be. */
  let everything = null;

  /** Whether an object is part of a drawing, which is measured whole, by its group. */
  function inDrawing(object) {
    for (let up = object.parent; up; up = up.parent) if (up.userData?.drawing) return true;
    return false;
  }

  /**
   * Puts the camera where everything in a box is in shot, and the clip planes around it --
   * or, with a `zoom` above one, that many times closer, the edges of the box left out.
   */
  function aimAt(box, zoom = 1) {
    const middle = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-4);

    const away = radius / Math.sin((camera.fov / 2) * Math.PI / 180) / zoom;
    standAt(middle.clone().add(new THREE.Vector3(1, 0.55, 1).normalize().multiplyScalar(away)), middle, radius);
  }

  /**
   * Puts the camera exactly here, orbiting that point: a view somebody chose, which framing
   * a box from the usual side could not give. The clip planes are set as if for what fills
   * the view from that far away.
   */
  function lookFrom(position, target) {
    const from = new THREE.Vector3(...position);
    const at = new THREE.Vector3(...target);
    const radius = Math.max(from.distanceTo(at) * Math.sin((camera.fov / 2) * Math.PI / 180), 1e-4);
    standAt(from, at, radius);
  }

  /** The camera at `position`, orbiting `target`, with clip planes for a view `radius` across. */
  function standAt(position, target, radius) {
    // A building is tens of metres across and a fitting is millimetres; near and far have
    // to follow the model rather than stay at the defaults, or one of the two z-fights.
    camera.near = radius / 1000;
    camera.position.copy(position);

    // Far enough for all of it, not only for what is framed: framed on one island, the map
    // it stands on still runs kilometres to the horizon, and zooming out should find the
    // rest of it there. A far plane costs next to nothing in depth precision -- the near
    // one is what sets that -- so this errs long, with room to zoom out.
    const reach = everything
      ? camera.position.distanceTo(everything.getCenter(new THREE.Vector3())) + everything.getSize(new THREE.Vector3()).length() / 2
      : 0;
    camera.far = Math.max(radius * 100, reach * 4);
    camera.updateProjectionMatrix();

    controls.target.copy(target);
    controls.update();
    invalidate();
  }

  /**
   * Starts the view on part of what is drawn rather than all of it: the camera framed on
   * these glTF nodes and everything under them, from the usual direction. The light, its
   * shadow and the ground stay on the whole model, so nothing outside the frame loses its
   * shadow. `zoom` comes closer than that, as `aimAt` does. Says whether there was anything
   * drawn to frame.
   */
  function frameOn(indices, zoom = 1) {
    const box = new THREE.Box3();
    for (const index of indices) box.union(boundsOf(placed3d.subtree(index)));
    if (box.isEmpty()) return false;
    aimAt(box, zoom);
    return true;
  }

  /** Puts the key light and its shadow on what a box holds, and the ground at `level`. */
  function lightAround(box, level) {
    const middle = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-4);

    // The key light is placed on the model rather than on the world, so its shadow camera
    // covers exactly what is being looked at. An orthographic box any bigger than the model
    // spends its texels on empty space, and the shadow goes soft and blocky.
    key.target.position.copy(middle);

    // Lower than overhead: at this elevation a shadow is about as long as the thing that
    // casts it, which is what gives a row of columns or a stand of trees any depth. Raise
    // the middle number to lift the sun and shorten them.
    key.position.copy(middle).add(new THREE.Vector3(-0.7, 0.62, 0.5).normalize().multiplyScalar(radius * 2.5));

    // Under the model, and wide enough that a shadow has somewhere to fall. It is clear
    // except where it is shadowed, so its size costs nothing to look at.
    ground.position.set(middle.x, level, middle.z);
    ground.scale.set(radius * 12, radius * 12, 1);

    // Wider than the model, because a low sun throws a shadow well past it, and a shadow
    // that leaves this box is a shadow that stops in mid air.
    const reach = radius * 2;
    const frustum = key.shadow.camera;
    frustum.left = -reach;
    frustum.right = reach;
    frustum.top = reach;
    frustum.bottom = -reach;
    frustum.near = radius * 0.1;
    frustum.far = radius * 6;
    frustum.updateProjectionMatrix();

    // Both biases scale with the model: a building is tens of metres and a fitting is
    // millimetres, and a bias that suits one stripes or detaches the other.
    key.shadow.normalBias = radius * 0.01;
  }

  /**
   * The draws asked for, in turn.
   *
   * A draw is several awaits long -- a frame, then the parse -- and two that overlap would
   * each clear what was there before either had added anything, and then both add their
   * model: the old picture and the new one on top of each other. That is what an edit
   * arriving while the first, slow draw is still under way did, since it draws again. So
   * each draw waits for the one before it, and the last one asked for is what stays.
   */
  let turns = Promise.resolve();

  function show(bytes) {
    const turn = turns.then(() => draw(bytes));
    turns = turn.catch(() => {});
    return turn;
  }

  /** Resolves once every draw asked for so far has finished, whether or not it worked. */
  const settled = () => turns;

  async function draw(bytes) {
    // Parsing a few hundred megabytes blocks the thread, so let the status line paint
    // before it starts rather than after it has finished.
    await new Promise(resolve => requestAnimationFrame(resolve));

    // What was on screen goes before the next file is parsed rather than after. Two
    // buildings will not both fit -- the point of this renderer is the big ones -- and a
    // parse that fails leaves an empty view saying so, which beats a stale one that lies.
    clear();

    const file = await new Promise((resolve, reject) => loader.parse(bytes, "", resolve, reject));
    placed3d.reset(file);
    const model = collapse(file.scene);
    content.add(model);
    // While editing, a redraw after an edit keeps the camera where it was: the point of
    // the edit was to look at that part, and being thrown back to the whole model is not.
    // Only picking, a redraw is another model, and is looked at afresh.
    if (!editing?.handle || !lookedOnce) look(model);
    lookedOnce = true;
    if (editing) editing.reattach();

    // What the card counts is draws, and a drawing is a group of them rather than one.
    drawn = 0;
    model.traverse(one => { if (one.isMesh || one.isLine || one.isLineSegments) drawn++; });
    triangles = model.userData.triangles ?? 0;
    invalidate();

    return { text: model.userData.summary, drawn };
  }

  // --- what each drawn instance is, for picking and moving -------------------
  // The batches hold every placement as a matrix, and nothing about which glTF node it
  // came from. That is kept here, alongside: each glTF node's world matrix as loaded, its
  // parent, and the batch instances that draw it -- which is what lets a click find a node
  // and a drag move it without building the model again.
  const placed3d = {
    associations: null,
    world: new Map(),     // glTF node index -> world Matrix4
    parent: new Map(),    // glTF node index -> parent index, or null
    children: new Map(),  // glTF node index -> child indices
    drawnBy: new Map(),   // glTF node index -> [{ batch, id, world }]
    byInstance: new Map(),// batch -> Map(instance id -> glTF node index)
    drawnMeshes: new Set(), // the loaded meshes that went into a batch, so can be moved
    lines: null,          // the one LineSegments holding every edge, in world space
    edges: new Map(),     // glTF node index -> [{ start, count }] vertex ranges in lines
    drawings: new Map(),  // glTF node index -> the group its SVG became, for picking it

    reset(file) {
      this.associations = file.parser?.associations ?? new Map();
      this.world.clear(); this.parent.clear(); this.children.clear();
      this.drawnBy.clear(); this.byInstance.clear(); this.drawings.clear();
      this.drawnMeshes.clear(); this.edges.clear(); this.lines = null;
      // The tinted instances belonged to batches that were just thrown away.
      if (editing) { editing.tinted = []; editing.outline.visible = false; }

      file.scene.updateMatrixWorld(true);
      file.scene.traverse(object => {
        const index = this.nodeOf(object, false);
        if (index === null) return;
        this.world.set(index, object.matrixWorld.clone());
        let up = object.parent;
        while (up && this.nodeOf(up, false) === null) up = up.parent;
        const parent = up ? this.nodeOf(up, false) : null;
        this.parent.set(index, parent);
        if (parent !== null) {
          if (!this.children.has(parent)) this.children.set(parent, []);
          this.children.get(parent).push(index);
        }
      });
    },

    /** The glTF node an object stands for; with `upwards`, the nearest one above it. */
    nodeOf(object, upwards = true) {
      for (let at = object; at; at = upwards ? at.parent : null) {
        const index = this.associations?.get(at)?.nodes;
        if (index !== undefined) return index;
        if (!upwards) break;
      }
      return null;
    },

    register(mesh, batch, id) {
      const index = this.nodeOf(mesh);
      if (index === null) return;
      this.drawnMeshes.add(mesh);
      if (!this.drawnBy.has(index)) this.drawnBy.set(index, []);
      this.drawnBy.get(index).push({ batch, id, world: mesh.matrixWorld.clone() });
      if (!this.byInstance.has(batch)) this.byInstance.set(batch, new Map());
      this.byInstance.get(batch).set(id, index);
    },

    /** The edge ranges drawn for these nodes. */
    edgeRanges(nodes) {
      return nodes.flatMap(node => this.edges.get(node) ?? []);
    },

    /** A copy of the edge positions in these ranges, to move from. */
    copyEdges(ranges) {
      const positions = this.lines?.geometry.attributes.position;
      return ranges.map(range => positions
        ? positions.array.slice(range.start * 3, (range.start + range.count) * 3) : new Float32Array());
    },

    /**
     * Puts the edges in these ranges at `matrix` times where they were: `from` holds the
     * positions to start from, one array per range, or they move from where they are.
     */
    moveEdges(ranges, matrix, from) {
      const positions = this.lines?.geometry.attributes.position;
      if (!positions || ranges.length === 0) return;
      const v = new THREE.Vector3();
      ranges.forEach((range, r) => {
        for (let i = 0; i < range.count; i++) {
          const at = (range.start + i) * 3;
          if (from) v.fromArray(from[r], i * 3); else v.fromArray(positions.array, at);
          v.applyMatrix4(matrix).toArray(positions.array, at);
        }
      });
      positions.needsUpdate = true;
    },

    subtree(index) {
      const all = [index];
      for (let i = 0; i < all.length; i++) all.push(...(this.children.get(all[i]) ?? []));
      return all;
    },
  };

  // --- picking a part, and editing it -----------------------------------------
  /**
   * What is picked, and how it is shown: set once clicking can pick parts. Picking is all
   * that inspecting does; editing adds the handle and the delete button, which are null
   * otherwise.
   */
  let editing = null;
  /** Whether the camera has been put on a model yet; while editing, it is only done once. */
  let lookedOnce = false;

  /**
   * The glTF node a click at this point on the canvas lands on, or null for nothing.
   *
   * Only what stands for a node is tried: the batches and the drawings. The edges are left
   * out, since a line is hit anywhere within a world unit of it -- a metre, on a building --
   * and testing every one of them on each click is most of the cost of a click.
   */
  const raycaster = new THREE.Raycaster();
  function pickAt(clientX, clientY) {
    const box = canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      ((clientX - box.left) / box.width) * 2 - 1,
      -((clientY - box.top) / box.height) * 2 + 1), camera);

    const targets = content.children.flatMap(model => model.children).filter(one => !one.isLine);
    for (const hit of raycaster.intersectObjects(targets, true)) {
      if (hit.object.isBatchedMesh) {
        const index = hit.batchId === undefined ? undefined : placed3d.byInstance.get(hit.object)?.get(hit.batchId);
        if (index !== undefined) return index;
        continue;
      }
      for (let at = hit.object; at; at = at.parent) {
        if (at.userData.node !== undefined) return at.userData.node;
      }
    }
    return null;
  }

  /**
   * Turns on picking: a click on the model -- a click, not an orbit -- picks the part under
   * it, and the part picked is shown tinted and boxed. `onPick(index)` is called with the
   * glTF node index, or null for a click on nothing or Esc; ↑ picks what holds the part.
   *
   * `busy()` says when a click is not a pick, such as while the handle is being dragged.
   * Returns a way to forget a press already under way, or null if picking was on already.
   */
  function enablePicking({ onPick, busy = () => false }) {
    if (editing) return null;

    // The selection is shown twice over: tinted, which reads on a light surface, and boxed,
    // which reads on any surface -- a tint multiplies the material's colour, so on black
    // paint it does nothing. The box is drawn through whatever is in front of it.
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#16867c";
    // A unit cube's edges, put where the selection is by a matrix: the box turns with the
    // part, rather than standing square to the world around a part that does not.
    const outline = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: new THREE.Color(accent), depthTest: false, transparent: true, opacity: 0.9 }));
    outline.matrixAutoUpdate = false;
    outline.renderOrder = 999;
    outline.visible = false;
    scene.add(outline);

    // Where the handle sits, when there is one.
    const proxy = new THREE.Object3D();
    scene.add(proxy);

    editing = {
      handle: null, remove: null, proxy, outline, selected: null, drag: null,
      reattach: () => attach(editing.selected),
      /** The instances tinted for the selection, to put back when it changes. */
      tinted: [],
      /** The selection's box, as of the last time it was placed: see orientedBoundsOf. */
      box: null,
    };

    let down = null;
    canvas.addEventListener("pointerdown", event => { down = { x: event.clientX, y: event.clientY }; });
    canvas.addEventListener("pointerup", event => {
      if (!down || busy()) return;
      const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
      down = null;
      if (moved > 4) return; // an orbit, not a click

      const index = pickAt(event.clientX, event.clientY);
      // A click on nothing -- the sky, the ground around the model -- lets go of the selection.
      if (index !== null || editing.selected !== null) onPick(index);
    });

    window.addEventListener("keydown", event => {
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, .monaco-editor")) return;
      if (event.key === "Escape") onPick(null);
      else if (event.key === "ArrowUp") {
        // A click lands on the smallest part under it; this climbs to what holds it.
        const parent = editing.selected === null ? null : placed3d.parent.get(editing.selected);
        if (parent === null || parent === undefined) return;
        onPick(parent);
        event.preventDefault();
      }
      else return;
      invalidate();
    });

    return { forgetPress: () => { down = null; } };
  }

  /**
   * Turns on picking and the transform handle. Only `mosaic edit` asks for this.
   *
   * `onPick(index)` is called with the glTF node index a click landed on, or null for a click
   * on nothing, or Esc. `onMoved(index, local)` is called when a drag ends, with the node's
   * new transform relative to its parent, as translation, rotation and scale. `onDelete()`
   * is called for the Delete or Backspace key, to delete whatever is selected.
   */
  async function enableEditing({ onPick, onMoved, onDelete }) {
    if (editing) return;
    const { TransformControls } = await import("three/addons/controls/TransformControls.js");

    let handle = null;
    const picking = enablePicking({ onPick, busy: () => handle?.dragging === true });
    if (!picking) return;
    handle = new TransformControls(camera, canvas);
    scene.add(handle.getHelper ? handle.getHelper() : handle);
    handle.addEventListener("change", invalidate);

    // A button for the Delete key, in the corner of the 3D panel while something is
    // selected: on a phone or tablet there is no key to press.
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "stage-delete";
    remove.title = "Delete the selected part (Delete)";
    remove.setAttribute("aria-label", "Delete the selected part");
    remove.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">'
      + '<path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5" fill="none" '
      + 'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      + '<span>Delete</span>';
    remove.hidden = true;
    remove.addEventListener("click", event => {
      event.stopPropagation();
      if (editing.selected !== null && !handle.dragging) onDelete?.();
    });
    canvas.parentElement?.append(remove);

    editing.handle = handle;
    editing.remove = remove;

    window.addEventListener("keydown", event => {
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, .monaco-editor")) return;
      if (event.key === "w" || event.key === "W") handle.setMode("translate");
      else if (event.key === "e" || event.key === "E") handle.setMode("rotate");
      else if (event.key === "r" || event.key === "R") handle.setMode("scale");
      else if (event.key === "Delete" || event.key === "Backspace") {
        if (editing.selected === null || handle.dragging) return;
        onDelete?.();
        event.preventDefault();
      }
      else return;
      invalidate();
    });

    handle.addEventListener("dragging-changed", event => {
      controls.enabled = !event.value;
      // Letting go of the handle is not a click on whatever is under it.
      picking.forgetPress();
      if (event.value) beginDrag(); else endDrag(onMoved);
    });
    handle.addEventListener("objectChange", duringDrag);
  }

  /** Turns on picking alone, for looking at what a part carries: no handle, nothing moves. */
  function enableInspecting({ onPick }) {
    enablePicking({ onPick });
  }

  /** How a selected part is tinted: a little towards the accent, a little brighter. */
  const TINT = new THREE.Color(0.74, 1.1, 1.04);
  const UNTINTED = new THREE.Color(1, 1, 1);

  /** The world-space bounds of everything drawn under these nodes. */
  function boundsOf(nodes) {
    const box = new THREE.Box3();
    const one = new THREE.Box3();
    for (const node of nodes) {
      for (const instance of placed3d.drawnBy.get(node) ?? []) {
        const geometry = instance.batch.getGeometryIdAt(instance.id);
        if (geometry < 0 || !instance.batch.getBoundingBoxAt(geometry, one)) continue;
        box.union(one.applyMatrix4(instance.world));
      }
      const drawing = placed3d.drawings.get(node);
      if (drawing) box.union(one.setFromObject(drawing));
    }
    return box;
  }

  /**
   * The vertices everything drawn under these nodes is made of, each with the matrix that
   * puts it in the world: `visit(positions, start, count, world)` once per drawn piece.
   */
  function eachDrawnPiece(nodes, visit) {
    const range = {};
    for (const node of nodes) {
      for (const instance of placed3d.drawnBy.get(node) ?? []) {
        if (!instance.batch.getVisibleAt(instance.id)) continue;
        const geometry = instance.batch.getGeometryIdAt(instance.id);
        if (geometry < 0) continue;
        instance.batch.getGeometryRangeAt(geometry, range);
        visit(instance.batch.geometry.attributes.position, range.vertexStart, range.vertexCount, instance.world,
              instance.batch, geometry);
      }
      const drawing = placed3d.drawings.get(node);
      if (!drawing) continue;
      drawing.updateWorldMatrix(true, true);
      drawing.traverse(part => {
        const position = part.isMesh ? part.geometry?.attributes?.position : undefined;
        if (position) visit(position, 0, position.count, part.matrixWorld, part.geometry, 0);
      });
    }
  }

  /** Directions spread evenly over the sphere, for finding a shape's outermost points. */
  const PROBES = (() => {
    const out = [];
    const count = 48;
    for (let i = 0; i < count; i++) {
      const y = 1 - (2 * i + 1) / count;
      const r = Math.sqrt(1 - y * y);
      const phi = i * Math.PI * (3 - Math.sqrt(5));
      out.push([Math.cos(phi) * r, y, Math.sin(phi) * r]);
    }
    return out;
  })();

  /**
   * A geometry's outermost vertices, in its own coordinates: the furthest one along each
   * probe direction. A few dozen points that outline the shape about as well as all of
   * its vertices, which is all choosing a box's orientation needs. Kept per geometry, since
   * every placement of it has the same ones.
   */
  const outermost = new WeakMap();
  function outermostOf(owner, id, position, start, count) {
    let byId = outermost.get(owner);
    if (!byId) outermost.set(owner, byId = new Map());
    const known = byId.get(id);
    if (known) return known;

    const best = PROBES.map(() => -Infinity);
    const at = PROBES.map(() => -1);
    for (let v = start; v < start + count; v++) {
      const x = position.getX(v), y = position.getY(v), z = position.getZ(v);
      for (let k = 0; k < PROBES.length; k++) {
        const [px, py, pz] = PROBES[k];
        const d = x * px + y * py + z * pz;
        if (d > best[k]) { best[k] = d; at[k] = v; }
      }
    }
    const points = [...new Set(at.filter(v => v >= 0))]
      .map(v => new THREE.Vector3(position.getX(v), position.getY(v), position.getZ(v)));
    byId.set(id, points);
    return points;
  }

  /** The convex hull of points in a plane, as [x, z] pairs, counter-clockwise. */
  function hull2d(points) {
    const sorted = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (sorted.length < 3) return sorted;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const p of sorted) {
      while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), p) <= 0) lower.pop();
      lower.push(p);
    }
    for (const p of sorted.reverse()) {
      while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), p) <= 0) upper.pop();
      upper.push(p);
    }
    return lower.slice(0, -1).concat(upper.slice(0, -1));
  }

  /**
   * The box around everything drawn under these nodes, standing upright and turned about
   * the vertical to fit: a road that runs diagonally gets a box along the road, not a square
   * one around the whole diagonal. Upright, because a model is -- a box free to tilt fits
   * a little tighter and reads a lot worse, leaning with every near-symmetric part.
   *
   * The turn is the one giving the smallest footprint, found on the outline of the parts'
   * outermost points; a box square to the world is kept when it is all but as small. The
   * extents are then measured on every vertex, so nothing sticks out of the box.
   *
   * Returns `{ matrix, centre }` -- the matrix places a unit cube on the box -- or null when
   * nothing is drawn.
   */
  function orientedBoundsOf(nodes) {
    const plan = [];
    let any = false;
    const world = new THREE.Vector3();
    eachDrawnPiece(nodes, (position, start, count, matrix, owner, id) => {
      if (count === 0) return;
      any = true;
      for (const point of outermostOf(owner, id, position, start, count)) {
        world.copy(point).applyMatrix4(matrix);
        plan.push([world.x, world.z]);
      }
    });
    if (!any) return null;

    // The turn: try each side of the outline as the box's first axis.
    const outline = hull2d(plan);
    const footprint = (ux, uz) => {
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const [x, z] of outline) {
        const a = x * ux + z * uz, b = -x * uz + z * ux;
        if (a < a0) a0 = a; if (a > a1) a1 = a;
        if (b < b0) b0 = b; if (b > b1) b1 = b;
      }
      return (a1 - a0) * (b1 - b0);
    };
    let ux = 1, uz = 0, smallest = footprint(1, 0);
    const square = smallest;
    for (let i = 0; i < outline.length; i++) {
      const p = outline[i], q = outline[(i + 1) % outline.length];
      const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (length < 1e-9) continue;
      const cx = (q[0] - p[0]) / length, cz = (q[1] - p[1]) / length;
      const area = footprint(cx, cz);
      if (area < smallest) { smallest = area; ux = cx; uz = cz; }
    }
    // Square to the world when that is within a percent: tidier, and what a building is.
    if (square <= smallest * 1.01) { ux = 1; uz = 0; }

    // The extents, exactly: each axis taken into the piece's own coordinates, so every
    // vertex is measured once per axis without being moved into the world first.
    const axes = [new THREE.Vector3(ux, 0, uz), new THREE.Vector3(0, 1, 0), new THREE.Vector3(-uz, 0, ux)];
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    const local = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const offset = [0, 0, 0];
    const linear = new THREE.Matrix3();
    eachDrawnPiece(nodes, (position, start, count, matrix) => {
      linear.setFromMatrix4(matrix).transpose();
      const e = matrix.elements;
      for (let k = 0; k < 3; k++) {
        local[k].copy(axes[k]).applyMatrix3(linear);
        offset[k] = axes[k].x * e[12] + axes[k].y * e[13] + axes[k].z * e[14];
      }
      for (let v = start; v < start + count; v++) {
        const x = position.getX(v), y = position.getY(v), z = position.getZ(v);
        for (let k = 0; k < 3; k++) {
          const d = x * local[k].x + y * local[k].y + z * local[k].z + offset[k];
          if (d < low[k]) low[k] = d;
          if (d > high[k]) high[k] = d;
        }
      }
    });
    if (!(low[0] <= high[0])) return null;

    // A flat part -- a drawing, a slab of no thickness -- still gets a box that can be seen.
    const largest = Math.max(high[0] - low[0], high[1] - low[1], high[2] - low[2]);
    const size = [0, 1, 2].map(k => Math.max(high[k] - low[k], largest * 1e-3, 1e-6));
    const mid = [0, 1, 2].map(k => (low[k] + high[k]) / 2);
    const centre = new THREE.Vector3()
      .addScaledVector(axes[0], mid[0]).addScaledVector(axes[1], mid[1]).addScaledVector(axes[2], mid[2]);
    const matrix = new THREE.Matrix4().makeBasis(
      axes[0].clone().multiplyScalar(size[0]),
      axes[1].clone().multiplyScalar(size[1]),
      axes[2].clone().multiplyScalar(size[2]),
    ).setPosition(centre);
    return { matrix, centre };
  }

  /** Puts the outline on the selection's box, moved by `delta` if a drag is under way. */
  function placeOutline(delta) {
    const box = editing.box;
    editing.outline.visible = !!box;
    if (!box) return;
    if (delta) editing.outline.matrix.multiplyMatrices(delta, box.matrix);
    else editing.outline.matrix.copy(box.matrix);
    editing.outline.matrixWorldNeedsUpdate = true;
  }

  function untint() {
    for (const { batch, id } of editing.tinted) batch.setColorAt(id, UNTINTED);
    editing.tinted = [];
  }

  /**
   * Selects a glTF node -- tinted, boxed, and with the handle on it while editing -- or lets
   * go of it with null.
   *
   * The handle goes at the middle of what the node draws, not at the node's origin: a
   * converted model often keeps its geometry in world coordinates under nodes with no
   * transform of their own, so every origin is the world's and every handle would sit in
   * one place, nowhere near the part. Where the handle sits does not change what a move
   * writes -- the move is measured from wherever it started, and written as the node's own
   * transform.
   */
  function attach(index) {
    if (!editing) return false;
    untint();
    editing.selected = index;
    const world = index === null ? undefined : placed3d.world.get(index);
    // The delete button is there while something is selected, and only then.
    if (editing.remove) editing.remove.hidden = !world;
    if (!world) {
      editing.handle?.detach();
      editing.outline.visible = false;
      invalidate();
      return false;
    }

    const nodes = placed3d.subtree(index);
    for (const node of nodes) {
      for (const instance of placed3d.drawnBy.get(node) ?? []) {
        instance.batch.setColorAt(instance.id, TINT);
        editing.tinted.push(instance);
      }
    }

    world.decompose(editing.proxy.position, editing.proxy.quaternion, editing.proxy.scale);
    editing.box = orientedBoundsOf(nodes);
    if (editing.box) editing.proxy.position.copy(editing.box.centre);
    placeOutline();

    editing.proxy.updateMatrixWorld(true);
    editing.handle?.attach(editing.proxy);
    invalidate();
    return true;
  }

  function beginDrag() {
    const index = editing.selected;
    if (index === null) return;
    editing.drag = {
      index,
      undo: editing.proxy.matrixWorld.clone().invert(),
      nodes: placed3d.subtree(index),
      delta: new THREE.Matrix4(),
      scratch: new THREE.Matrix4(),
    };
    editing.drag.edges = placed3d.edgeRanges(editing.drag.nodes);
    editing.drag.edgesFrom = placed3d.copyEdges(editing.drag.edges);
  }

  /** Moves every instance under the node by however far the handle has gone. */
  function duringDrag() {
    const drag = editing?.drag;
    if (!drag) return;
    editing.proxy.updateMatrixWorld(true);
    drag.delta.multiplyMatrices(editing.proxy.matrixWorld, drag.undo);
    for (const node of drag.nodes) {
      for (const one of placed3d.drawnBy.get(node) ?? []) {
        one.batch.setMatrixAt(one.id, drag.scratch.multiplyMatrices(drag.delta, one.world));
      }
    }
    placed3d.moveEdges(drag.edges, drag.delta, drag.edgesFrom);
    placeOutline(drag.delta);
    invalidate();
  }

  function endDrag(onMoved) {
    const drag = editing.drag;
    if (!drag) return;
    // One last update, so what is kept is exactly where the handle let go.
    duringDrag();
    editing.drag = null;

    // What was moved stays moved: the remembered matrices follow, so the next drag starts
    // from here, and the batches' bounds are measured again for picking.
    const touched = new Set();
    for (const node of drag.nodes) {
      placed3d.world.get(node)?.premultiply(drag.delta);
      for (const one of placed3d.drawnBy.get(node) ?? []) {
        one.world.premultiply(drag.delta);
        touched.add(one.batch);
      }
    }
    for (const batch of touched) { batch.computeBoundingBox(); batch.computeBoundingSphere(); }
    editing.box = orientedBoundsOf(drag.nodes);
    placeOutline();

    // The node's transform is relative to its parent, so that is what is handed back.
    const world = placed3d.world.get(drag.index);
    const parentIndex = placed3d.parent.get(drag.index);
    const parentWorld = parentIndex === null || parentIndex === undefined
      ? new THREE.Matrix4() : placed3d.world.get(parentIndex) ?? new THREE.Matrix4();
    const local = parentWorld.clone().invert().multiply(world);

    const translation = new THREE.Vector3(), rotation = new THREE.Quaternion(), scale = new THREE.Vector3();
    local.decompose(translation, rotation, scale);
    const round = values => values.map(v => Math.round(v * 1e6) / 1e6);

    onMoved(drag.index, {
      translation: round(translation.toArray()),
      rotation: round(rotation.toArray()),
      scale: round(scale.toArray()),
    });
  }

  /** Whether a part is being dragged right now. */
  const dragging = () => !!editing?.drag;

  /** A Mosaic `core::transform` value as a matrix: a glTF matrix, or translation, rotation, scale. */
  function matrixOf(value) {
    if (Array.isArray(value?.matrix) && value.matrix.length === 16) return new THREE.Matrix4().fromArray(value.matrix);
    return new THREE.Matrix4().compose(
      new THREE.Vector3(...(value?.translation ?? [0, 0, 0])),
      new THREE.Quaternion(...(value?.rotation ?? [0, 0, 0, 1])),
      new THREE.Vector3(...(value?.scale ?? [1, 1, 1])),
    );
  }

  /**
   * Gives glTF nodes a new local transform in place, moving everything drawn under them,
   * without building the model again. How an edit someone else made is shown.
   *
   * Each node is put where its parent's world matrix and the new local transform say, and
   * the move from where it was to there is applied to its whole subtree, the way a drag
   * moves it. Says whether every node could be moved this way; if not, the caller draws
   * the model again instead.
   */
  function setLocal(indices, value) {
    const local = matrixOf(value);
    const touched = new Set();
    const delta = new THREE.Matrix4();
    for (const index of indices) {
      const old = placed3d.world.get(index);
      if (!old) return false;
      const parentIndex = placed3d.parent.get(index);
      const parentWorld = parentIndex === null || parentIndex === undefined
        ? new THREE.Matrix4() : placed3d.world.get(parentIndex);
      if (!parentWorld) return false;

      delta.multiplyMatrices(parentWorld, local).multiply(old.clone().invert());
      placed3d.moveEdges(placed3d.edgeRanges(placed3d.subtree(index)), delta);
      for (const node of placed3d.subtree(index)) {
        placed3d.world.get(node)?.premultiply(delta);
        for (const one of placed3d.drawnBy.get(node) ?? []) {
          one.world.premultiply(delta);
          one.batch.setMatrixAt(one.id, one.world);
          touched.add(one.batch);
        }
      }
    }
    for (const batch of touched) { batch.computeBoundingBox(); batch.computeBoundingSphere(); }

    // The handle and the outline follow, if what moved was under the selection or above it.
    if (editing && !editing.drag && editing.selected !== null) attach(editing.selected);
    invalidate();
    return true;
  }

  /**
   * Stops drawing glTF nodes' own geometry and edges, in place, without building the model
   * again: how a delete is shown. Only the nodes themselves go -- what hangs under them is
   * drawn on where it was.
   *
   * Their batch instances are hidden, which picking skips too, and their edges are folded
   * onto a point. They are forgotten as drawn, so a later move does not bring them back.
   */
  function hide(indices) {
    const touched = new Set();
    const positions = placed3d.lines?.geometry.attributes.position;
    for (const index of indices) {
      for (const one of placed3d.drawnBy.get(index) ?? []) {
        one.batch.setVisibleAt(one.id, false);
        touched.add(one.batch);
      }
      if (positions) {
        for (const range of placed3d.edgeRanges([index])) {
          const first = range.start * 3;
          for (let i = 1; i < range.count; i++) positions.array.copyWithin(first + i * 3, first, first + 3);
        }
        positions.needsUpdate = true;
      }
      placed3d.drawnBy.delete(index);
      placed3d.edges.delete(index);
    }
    for (const batch of touched) { batch.computeBoundingBox(); batch.computeBoundingSphere(); }

    if (editing && editing.selected !== null && indices.includes(Number(editing.selected))) attach(null);
    invalidate();
  }

  return { show, settled, clear, frameOn, lookFrom, enableEditing, enableInspecting, attach, dragging, setLocal, hide };
}

async function intoViewer(saying, pending) {
  say(saying);
  try {
    const response = await pending;
    const bytes = await response.arrayBuffer();

    const nodes = response.headers.get("x-mosaic-nodes");
    const meshes = response.headers.get("x-mosaic-meshes");

    const drawing = await viewer();
    say("drawing " + (bytes.byteLength / 1048576).toFixed(1) + " MB of glb…");
    const summary = await drawing.show(bytes);

    // A selection can be all links and no geometry, which looks like a broken viewer
    // rather than what it is: nodes that carry no mesh of their own.
    // What decides it is what came out of the drawing, not what the meshes header said --
    // an SVG is drawable and is not a mesh, so a file can have none and still show.
    if (summary.drawn === 0) {
      say((nodes ? nodes + " nodes, " : "") + "nothing to draw in the answer", true);
      return;
    }

    say((nodes ? nodes + " nodes, " : "") + (meshes ? meshes + " meshes, " : "")
        + bytes.byteLength + " bytes of glb — " + summary.text);
  } catch (error) {
    say(String(error.message ?? error), true);
  }
}

// --- wiring ----------------------------------------------------------------

$("file").onchange = async event => {
  const files = [...event.target.files];
  let last;

  for (const file of files) {
    say("uploading " + file.name + "…");
    try {
      const added = await source.add(file.name, new Uint8Array(await file.arrayBuffer()));
      last = added;

      // Whatever was just added is what you want to look at.
      state.shown.add(added.id);
      state.version.set(added.id, added.versions[added.versions.length - 1].versionId);
    } catch (error) {
      say(file.name + ": " + (error.message ?? error), true);
      return;
    }
  }

  event.target.value = "";
  await loadTesserae();
  if (last) await loadScene();
};

$("whole").onclick = () => showEverything();

/**
 * Saves what is on show as a .glb: every tessera ticked, composed the way it is drawn, with
 * every edit made since. It is built again rather than taken from what was drawn, since an
 * edit moves the drawing without building a new glb.
 *
 * Where the browser has a real save dialog (Chrome, Edge) it asks where, and it has to ask
 * first, straight from the click: a browser allows that only while the click is fresh, and
 * building a large model takes long enough to lose it. Elsewhere the file is downloaded.
 */
async function exportGlb() {
  const versions = shownVersions();
  if (versions.length === 0) return;

  const names = state.tesserae.filter(one => state.shown.has(one.id)).map(one => one.name);
  const suggested = (names.length === 1 ? names[0] : names.length > 1 ? "scene" : "mosaic") + ".glb";

  let target;
  if (window.showSaveFilePicker) {
    try {
      target = await window.showSaveFilePicker({
        suggestedName: suggested,
        types: [{ description: "glTF binary", accept: { "model/gltf-binary": [".glb"] } }],
      });
    } catch (error) {
      if (error?.name === "AbortError") return say("not exported");
      throw error;
    }
  }

  const button = $("export-glb");
  button.disabled = true;
  say("composing the glb…");
  try {
    const bytes = await source.glb({
      versions,
      nodes: null,
      includeChildren: true,
      compose: compose(),
      componentTypes: TREE_FROM_GLB,
    });
    const blob = new Blob([bytes], { type: "model/gltf-binary" });
    const size = (blob.size / 1048576).toFixed(1) + " MB";

    if (target) {
      const writable = await target.createWritable();
      await writable.write(blob);
      await writable.close();
      say("exported " + target.name + " (" + size + ")");
    } else {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = suggested;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      say("downloaded " + suggested + " (" + size + ")");
    }
  } catch (error) {
    say("could not export: " + (error.message ?? error), true);
  } finally {
    button.disabled = !state.scene;
  }
}

$("export-glb").onclick = () => void exportGlb().catch(error => say("could not export: " + (error.message ?? error), true));

/**
 * Draws everything again, from whatever the source says now.
 *
 * Used after an archive has been edited in place: the bytes behind the scene changed, so
 * the glb has to be built again rather than redrawn. What was selected and opened is kept,
 * since the point of an edit is usually to look at the same thing differently.
 */
export async function reload() {
  const selected = state.selected;
  state.components.clear();
  state.glb = null;

  await loadScene();

  if (selected && state.scene?.nodes[selected]) select(selected);
}

/**
 * Starts the viewer against somewhere to get archives from.
 *
 * Both builds come through here. What differs between them is the argument: a source that
 * asks a server, or one holding archives read out of a folder of static files.
 */
export async function start(from) {
  source = from;

  // Switching to another set of archives is switching to another scene: nothing about
  // what was shown, selected or opened means anything against the new one.
  state.tesserae = [];
  state.shown.clear();
  state.version.clear();
  state.expanded.clear();
  state.components.clear();
  state.scene = null;
  state.selected = null;
  state.glb = null;
  // The drawing lets go of what was picked too: a pick is a place in the last model.
  stage?.then(drawing => drawing.attach(null), () => {});

  // Uploading is the one thing not every source can do. Rather than offering a control
  // that would fail, the page drops it.
  const upload = $("file")?.closest("label");
  if (upload && !canUpload()) upload.hidden = true;

  await loadTesserae();
}
