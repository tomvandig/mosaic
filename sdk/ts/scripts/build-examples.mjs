/**
 * Fills `docs/dist/viewer/examples` with the archives the static viewer shows.
 *
 * Each example is a folder of its own holding everything it needs and nothing it does
 * not. That is the rule the viewer enforces from the other side: an import is resolved
 * relative to the archive that declares it and is refused if it points outside the
 * example, so an example has to be self-contained to work at all.
 *
 * Which files those are is not listed here, only the archives to show. Everything else
 * follows from what they import: a scene that names a model brings the model, and it is
 * found by reading rather than by being written down.
 *
 * Archives are deflated on the way through. They are mostly json and mostly repetition,
 * and an archive of a few megabytes often goes to a fraction of itself, which is the
 * difference between a page that opens and one that is waited for.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LoadMosaicFile, WriteMosaicFile } from "../src/MosaicFile.ts";
import { packMosaicSource } from "../src/MosaicPack.ts";
import { convertGltfFile } from "../src/gltf/GltfConvertFs.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(root, "..", "..");
const into = path.join(repo, "docs", "dist", "viewer", "examples");

/**
 * What to publish.
 *
 * `archives` names what becomes a tessera in the viewer -- one row in its list. Imports
 * are not tesserae: they are merged underneath the archive that imports them, so a scene
 * that places a model is one row, not two.
 *
 * `model` is a glTF to convert instead, the way `mosaic pack --stable-ids` does, into the
 * one archive `archives` names.
 */
const EXAMPLES = [
    {
        id: "helmet",
        name: "Helmet on a plaza",
        description: "A small scene importing a model: two archives, one of which places the other.",
        from: "sdk/ts/test-data",
        archives: ["helmet-plaza.tsr"],
    },
    {
        id: "instanced-boxes",
        name: "One box, many places",
        description: "A single mesh placed a dozen times. Every box in the tree is the same geometry.",
        from: "sdk/ts/test-data",
        archives: ["instanced-boxes.tsr"],
    },
    {
        id: "typed-boxes",
        name: "Boxes by type",
        description: "Parts whose geometry belongs to the type they are, rather than to them. "
            + "Turn compose off and they disappear.",
        from: "sdk/ts/test-data",
        archives: ["typed-boxes.tsr"],
    },
    {
        id: "ferrari",
        name: "Ferrari F40",
        description: "A car converted from glTF, one Mosaic node per part. Used by the docs to show editing together.",
        model: "docs/content/public/models/lb-works_ferrari_f40__www.vecarz.com.glb",
        archives: ["ferrari.tsr"],
    },
];

const KB = bytes => (bytes / 1024).toFixed(0) + " KB";
const MB = bytes => (bytes / 1048576).toFixed(1) + " MB";

/** An import as a path relative to the archive that declares it, or nothing. */
function importedPath(from, uri) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri) && !/^file:/i.test(uri)) return undefined;
    const cleaned = decodeURIComponent(uri.replace(/^file:\/*/i, ""));
    return path.normalize(path.join(path.dirname(from), cleaned));
}

/**
 * Every archive an example needs, found by following what it imports.
 *
 * Paths come back relative to the source directory, so copying them keeps whatever shape
 * they had -- an import naming `parts/wall.tsr` still finds it there afterwards.
 */
async function reachable(directory, archives, warnings) {
    const found = new Map();

    async function visit(relative) {
        if (found.has(relative)) return;

        const file = path.join(directory, relative);
        if (!fs.existsSync(file)) throw new Error(`${relative} is not in ${directory}`);

        const loaded = await LoadMosaicFile(new Uint8Array(fs.readFileSync(file)));
        found.set(relative, loaded);

        for (const entry of loaded.index.imports ?? []) {
            const next = importedPath(relative, entry.uri);
            if (next === undefined) {
                warnings.push(`${relative} imports ${entry.uri}, which is not a file to copy`);
                continue;
            }
            if (next.startsWith("..")) {
                throw new Error(`${relative} imports ${entry.uri}, which is outside ${directory}`);
            }
            await visit(next);
        }
    }

    for (const archive of archives) await visit(archive);
    return found;
}

/** `s1` -> `S1`, `tall-building` -> `Tall building`. */
function prettify(id) {
    const words = id.split(/[-_]+/).filter(Boolean);
    const first = words[0] ?? id;
    return [first.charAt(0).toUpperCase() + first.slice(1), ...words.slice(1)].join(" ");
}

/**
 * An example folder somebody put here by hand.
 *
 * Nothing needs declaring for one of these: the archives are the .tsr files in it, and
 * which of them to show is whatever nothing else imports -- a scene that pulls in four
 * models is one example, not five. A folder can say more about itself in an
 * `example.json`, and anything it does not say is worked out here.
 */
async function discover(id) {
    const directory = path.join(into, id);
    const names = fs.readdirSync(directory).filter(name => name.endsWith(".tsr"));
    if (names.length === 0) return undefined;

    const imported = new Set();
    for (const name of names) {
        const loaded = await LoadMosaicFile(new Uint8Array(fs.readFileSync(path.join(directory, name))));
        for (const entry of loaded.index.imports ?? []) {
            const target = importedPath(name, entry.uri);
            if (target !== undefined) imported.add(target.split(path.sep).join("/"));
        }
    }

    const roots = names.filter(name => !imported.has(name));

    let said = {};
    const manifestFile = path.join(directory, "example.json");
    if (fs.existsSync(manifestFile)) said = JSON.parse(fs.readFileSync(manifestFile, "utf-8"));

    return {
        id,
        name: said.name ?? prettify(id),
        ...(said.description ? { description: said.description } : {}),
        archives: said.archives ?? (roots.length > 0 ? roots : names),
        ...(said.shown ? { shown: said.shown } : {}),
        // Where the view starts: framed on some nodes, one selected. See ExampleStart.
        ...(said.start ? { start: said.start } : {}),
        bytes: names.reduce((sum, name) => sum + fs.statSync(path.join(directory, name)).size, 0),
        files: names.length,
    };
}

// Only the folders this script owns are rebuilt. Anything else in here was put here by
// somebody, and deleting it to regenerate five examples would be a poor trade.
fs.mkdirSync(into, { recursive: true });
const ours = new Set(EXAMPLES.map(example => example.id));
for (const id of ours) fs.rmSync(path.join(into, id), { recursive: true, force: true });

const manifests = [];
let totalBefore = 0, totalAfter = 0;

for (const example of EXAMPLES) {
    const directory = path.join(repo, example.from ?? ".");
    const warnings = [];

    const target = path.join(into, example.id);
    const files = example.model
        ? new Map([[example.archives[0], await LoadMosaicFile(
            await packMosaicSource(convertGltfFile(path.join(repo, example.model), { stableIds: true }).document))]])
        : await reachable(directory, example.archives, warnings);

    let before = 0, after = 0;
    for (const [relative, loaded] of files) {
        const wrote = await WriteMosaicFile(loaded);
        const file = path.join(target, relative);

        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, wrote);

        before += example.model ? fs.statSync(path.join(repo, example.model)).size
            : fs.statSync(path.join(directory, relative)).size;
        after += wrote.byteLength;
    }

    totalBefore += before;
    totalAfter += after;

    manifests.push({
        id: example.id,
        name: example.name,
        ...(example.description ? { description: example.description } : {}),
        archives: example.archives,
        ...(example.shown ? { shown: example.shown } : {}),
        ...(example.start ? { start: example.start } : {}),
    });

    console.log(example.id.padEnd(14) + String(files.size).padStart(3) + " files  "
        + KB(before).padStart(10) + " -> " + KB(after).padStart(9)
        + (warnings.length ? "   (" + warnings.length + " skipped)" : ""));
    for (const warning of warnings) console.log("               " + warning);
}

// --- whatever else is in here -----------------------------------------------
const dropped = fs.readdirSync(into, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !ours.has(entry.name))
    .map(entry => entry.name)
    .sort();

for (const id of dropped) {
    const found = await discover(id);
    if (!found) {
        console.log(id.padEnd(14) + "  no .tsr in it, so it is not an example");
        continue;
    }

    const { bytes, files, ...manifest } = found;
    manifests.push(manifest);

    console.log(id.padEnd(14) + String(files).padStart(3) + " files  "
        + KB(bytes).padStart(10) + "   found here, showing "
        + manifest.archives.join(", "));
}

fs.writeFileSync(path.join(into, "index.json"), JSON.stringify({ examples: manifests }, null, 2) + "\n");

console.log("\n" + manifests.length + " examples"
    + (dropped.length ? " (" + dropped.length + " found rather than built)" : "")
    + ", " + MB(totalBefore) + " -> " + MB(totalAfter) + " built"
    + "  ->  " + path.relative(repo, into));
