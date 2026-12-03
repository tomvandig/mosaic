import test from "node:test";
import assert from "node:assert/strict";
import { collapseNodesByPath, diffArchives, diffFiles, federate } from "../src/MosaicFileOperations.ts";
import { LoadMosaicFile, MosaicFile, WriteMosaicFile } from "../src/MosaicFile.ts";
import { Operation, Type, type ComponentElement } from "../src/MosaicIndexFile.ts";
import { packMosaicSource } from "../src/MosaicPack.ts";
import { componentsOf, loadExample, resolve } from "./fixtures.ts";
import { indexOf, operationOf } from "../src/ComponentReference.ts";
import { nameUuid } from "../src/Versions.ts";

const WALL = "acme::geometry::wall";
const NORTH = "11111111-1111-4111-8111-111111111111";
const SOUTH = "22222222-2222-4222-8222-222222222222";
const EAST = "33333333-3333-4333-8333-333333333333";
const MARK = "acme::mark";

/**
 * The state a reader actually sees: every node's surviving components, resolved to the
 * rows they point at. Comparing this rather than raw indices keeps the assertions about
 * what the format means instead of how a particular operation happened to lay it out.
 */
function leadingState(file: MosaicFile): Record<string, Record<string, unknown>> {
    const state: Record<string, Record<string, unknown>> = {};

    for (const [id, node] of collapseNodesByPath(file)) {
        const components: Record<string, unknown> = {};
        for (const ref of node.components ?? []) {
            components[ref.id] = resolve(file, ref.type, indexOf(ref));
        }
        state[id] = components;
    }

    return state;
}

test("collapsing layered sections applies the newest value per component", async () => {
    const file = await loadExample("house-v2");

    assert.deepEqual(leadingState(file), {
        [NORTH]: { geometry: { name: "North wall", height: 2.7, loadBearing: true } },
        [SOUTH]: { geometry: { name: "South wall", height: 2.4, loadBearing: false } },
        [EAST]: { geometry: { name: "East wall", height: 2.7, loadBearing: false } },
    });
});

test("a DELETE in a later section removes the inherited component", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    assert.deepEqual(Object.keys(leadingState(v1)[NORTH]), ["geometry", "paint"]);
    assert.deepEqual(Object.keys(leadingState(v2)[NORTH]), ["geometry"]);
});

test("diffing reports changed and added nodes, and leaves untouched ones out", async () => {
    const diff = diffFiles(await loadExample("house-v1"), await loadExample("house-v2"), false);

    assert.deepEqual(diff.nodes.map(n => n.id), [NORTH, EAST]);

    const north = diff.nodes[0].components!;
    assert.deepEqual(north.map(c => c.id), ["geometry"]);
    // An absent operation is VALUE, which is what a diff writes for a change.
    assert.equal(operationOf(north[0]!), Operation.Value);
    assert.equal(north[0].index, 2);

    assert.deepEqual(diff.nodes[1].components!.map(c => c.id), ["geometry"]);
});

test("diffing with markMissingFromNewAsDelete emits DELETE for dropped components", async () => {
    const diff = diffFiles(await loadExample("house-v1"), await loadExample("house-v2"), true);

    const north = diff.nodes.find(n => n.id === NORTH)!.components!;
    assert.deepEqual(north.map(c => c.id), ["geometry", "paint"]);
    assert.equal(operationOf(north[1]!), Operation.Delete);
});

test("federating with history keeps every section from both files", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    const merged = federate(v1, v2, true);

    assert.deepEqual(merged.index.sections.map(s => s.header.id),
        [...v1.index.sections, ...v2.index.sections].map(s => s.header.id));
    assert.equal(merged.index.header.mosaicVersion, v2.index.header.mosaicVersion);
    for (const filename of [`${WALL}.ndjson`, "acme::material::paint.ndjson"]) {
        assert.ok(merged.index.componentTables.some(t => t.filename === filename), `missing table ${filename}`);
    }
});

test("federating with history preserves what a reader sees", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    assert.deepEqual(leadingState(federate(v1, v2, true)), leadingState(v2));
});

test("federating with history rewrites component indices to stay resolvable", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    const merged = federate(v1, v2, true);

    for (const section of merged.index.sections) {
        for (const node of section.nodes) {
            for (const ref of node.components ?? []) {
                assert.doesNotThrow(
                    () => merged.readRawComponent(ref.type, indexOf(ref)),
                    `${section.header.id}/${node.id}/${ref.id} points at a missing row`,
                );
            }
        }
    }
});

test("federating without history drops superseded component rows", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    const collapsed = federate(v1, v2, false);
    const kept = collapsed.serializedComponents.get(WALL)!.map(row => JSON.parse(row).name);

    // Only the three walls still standing, not the six rows the two files hold between them.
    assert.deepEqual(kept.sort(), ["East wall", "North wall", "South wall"]);
});

test("federating without history preserves what a reader sees", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    assert.deepEqual(leadingState(federate(v1, v2, false)), leadingState(v2));
});

/**
 * A file whose second section applies `later` over a first section carrying `first`,
 * both on one node, so a test can say what layering does to the order of a node's
 * components without going through an example.
 */
async function layered(first: string[], later: ComponentElement[]): Promise<MosaicFile> {
    // One tessera, two versions: `later` made on `first`.
    const section = (id: string, components: ComponentElement[]) => ({
        header: {
            id: nameUuid("test/layered"), version: nameUuid(`test/layered/${id}`),
            ...(id === "later" ? { previousVersion: nameUuid("test/layered/first") } : {}),
            message: id,
            author: "", timestamp: "2026-01-01T00:00:00.000Z", application: "test",
        },
        nodes: [{ id: "node", components }],
    });

    return await LoadMosaicFile(await packMosaicSource({
        components: { [MARK]: first.map(name => ({ name })) },
        index: {
            header: { mosaicVersion: "post-alpha" },
            imports: [],
            componentTables: [{
                filename: `${MARK}.ndjson`,
                type: Type.Ndjson,
                schema: {
                    "x-mosaic-id": MARK, type: "object", additionalProperties: false,
                    properties: { name: { type: "string" } },
                },
            }],
            sections: [
                section("first", first.map((name, index) => ({ type: MARK, id: name, index }))),
                section("later", later),
            ],
        },
    }));
}

/** The ids a node's components are left in, in order. */
const orderOf = (file: MosaicFile) => collapseNodesByPath(file).get("node")!.components!.map(c => c.id);

test("a delete closes its hole and leaves the order around it alone", async () => {
    // The merge marks a deleted component rather than splicing it out, and closes the
    // holes at the end. What survives has to be in the order it was already in.
    const file = await layered(["a", "b", "c", "d"], [{ type: MARK, id: "b", operation: Operation.Delete }]);

    assert.deepEqual(orderOf(file), ["a", "c", "d"]);
});

test("several deletes in one section all close, however they are ordered", async () => {
    const file = await layered(["a", "b", "c", "d", "e"], [
        { type: MARK, id: "d", operation: Operation.Delete },
        { type: MARK, id: "a", operation: Operation.Delete },
        { type: MARK, id: "c", operation: Operation.Delete },
    ]);

    assert.deepEqual(orderOf(file), ["b", "e"]);
});

test("a component deleted and set again in one section comes back at the end", async () => {
    // Deleting drops the position the component held, so setting it again in the same
    // section appends rather than writing into the hole -- which is where splicing it out
    // and pushing it back would have put it too.
    const file = await layered(["a", "b", "c"], [
        { type: MARK, id: "b", operation: Operation.Delete },
        { type: MARK, id: "c", operation: Operation.Delete },
        { type: MARK, id: "b", index: 1 },
    ]);

    assert.deepEqual(orderOf(file), ["a", "b"]);
    assert.deepEqual(componentsOf(file, "node"), { a: { name: "a" }, b: { name: "b" } });
});

test("setting a component that is already there keeps its position", async () => {
    const file = await layered(["a", "b", "c"], [{ type: MARK, id: "c", index: 0 }]);

    assert.deepEqual(orderOf(file), ["a", "b", "c"]);
    // In place, but pointing at what the later section said.
    assert.deepEqual(componentsOf(file, "node").c, { name: "a" });
});

test("a delete for a component that is not there does nothing", async () => {
    const file = await layered(["a", "b"], [{ type: MARK, id: "gone", operation: Operation.Delete }]);

    assert.deepEqual(orderOf(file), ["a", "b"]);
});

// ---------------------------------------------------------------------------
// diffArchives: the changes between two independent files
// ---------------------------------------------------------------------------

/** The leading state without nodes that hold nothing: a fully deleted node reads as absent. */
function visibleState(file: MosaicFile) {
    return Object.fromEntries(Object.entries(leadingState(file)).filter(([, components]) => Object.keys(components).length > 0));
}

/** The same file packed again with its history collapsed: same values, different rows. */
function repacked(file: MosaicFile): MosaicFile {
    return federate(new MosaicFile(), file, false);
}

test("diffArchives: applying the diff to the old file gives the new one", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    const diff = diffArchives(v1, v2);

    assert.equal(diff.index.sections.length, 1);
    assert.deepEqual(diff.index.sections[0]!.nodes.map(n => n.id).sort(), [NORTH, EAST].sort());
    assert.deepEqual(visibleState(federate(v1, diff, true)), visibleState(v2));
});

test("diffArchives: deletes carry the type they remove and no row", async () => {
    const diff = diffArchives(await loadExample("house-v1"), await loadExample("house-v2"));

    const north = diff.index.sections[0]!.nodes.find(n => n.id === NORTH)!.components!;
    const paint = north.find(c => c.id === "paint")!;
    assert.equal(operationOf(paint), Operation.Delete);
    assert.notEqual(paint.type, "");
    assert.equal(paint.index, undefined);
});

test("diffArchives: compares values, so a file packed differently has no changes", async () => {
    const v2 = await loadExample("house-v2");
    const again = repacked(v2);

    // The rows moved, so comparing by row reports changes that are not there.
    assert.ok(diffFiles(v2, again, false).nodes.length > 0);
    assert.equal(diffArchives(v2, again).index.sections[0]!.nodes.length, 0);
});

test("diffArchives: a changed value at the same row is a change", async () => {
    const v1 = await loadExample("house-v1");
    const edited = await loadExample("house-v1");

    const rows = edited.serializedComponents.get(WALL)!;
    const row = JSON.parse(rows[0]!);
    rows[0] = JSON.stringify({ ...row, height: row.height + 1 });

    const diff = diffArchives(v1, edited);
    assert.equal(diff.index.sections[0]!.nodes.length, 1);
    assert.deepEqual(visibleState(federate(v1, diff, true)), visibleState(edited));
});

test("diffArchives: a node the new file lacks is deleted when applied", async () => {
    const v1 = await loadExample("house-v1");
    const v2 = await loadExample("house-v2");

    // Backwards: v1 has no east wall and still has its paint.
    const diff = diffArchives(v2, v1);
    const east = diff.index.sections[0]!.nodes.find(n => n.id === EAST)!;
    assert.ok(east.components!.every(c => operationOf(c) === Operation.Delete));

    assert.deepEqual(visibleState(federate(v2, diff, true)), visibleState(v1));
});

test("diffArchives: without deletes, nothing is taken away", async () => {
    const diff = diffArchives(await loadExample("house-v2"), await loadExample("house-v1"), { deletes: false });

    const all = diff.index.sections[0]!.nodes.flatMap(n => n.components ?? []);
    assert.ok(all.every(c => operationOf(c) !== Operation.Delete));
    assert.ok(!diff.index.sections[0]!.nodes.some(n => n.id === EAST));
});

test("diffArchives: the diff is an archive of its own, with the schemas it needs", async () => {
    const diff = diffArchives(await loadExample("house-v1"), await loadExample("house-v2"));

    const reloaded = await LoadMosaicFile(await WriteMosaicFile(diff));
    assert.deepEqual(reloaded.index.componentTables.map(t => t.filename), [`${WALL}.ndjson`]);
    assert.ok(reloaded.index.componentTables[0]!.schema);
    assert.deepEqual(visibleState(reloaded), visibleState(diff));
});

// ---------------------------------------------------------------------------
// federate: what the merged file's index holds
// ---------------------------------------------------------------------------

test("federate lists each component table once", async () => {
    const merged = federate(await loadExample("house-v1"), await loadExample("house-v2"), true);

    const names = merged.index.componentTables.map(t => t.filename);
    assert.deepEqual(names, [...new Set(names)]);
});

test("federate keeps both files' imports, each once, the old file's first", async () => {
    const older = await loadExample("house-v1");
    const newer = await loadExample("house-v2");
    older.AddImport({ uri: "site.tsr" });
    older.AddImport({ uri: "shared.tsr" });
    newer.AddImport({ uri: "shared.tsr" });
    newer.AddImport({ uri: "trees.tsr" });

    for (const keepHistory of [true, false]) {
        const merged = federate(older, newer, keepHistory);
        assert.deepEqual(merged.index.imports.map(i => i.uri), ["site.tsr", "shared.tsr", "trees.tsr"]);
    }
});

test("federate without history drops the table of a type whose every value was superseded", async () => {
    const v1 = await loadExample("house-v1");
    // v2 deletes the only paint there is.
    const collapsed = federate(new MosaicFile(), await loadExample("house-v2"), false);
    const paintTable = v1.index.componentTables.find(t => t.filename !== `${WALL}.ndjson`);

    assert.ok(paintTable, "house-v1 should carry a second table to drop");
    assert.ok(!collapsed.index.componentTables.some(t => t.filename === paintTable!.filename));
    assert.deepEqual(collapsed.index.componentTables.map(t => t.filename), [`${WALL}.ndjson`]);
});
