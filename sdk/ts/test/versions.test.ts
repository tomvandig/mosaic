import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { LoadMosaicFile, MosaicFile, WriteMosaicFile } from "../src/MosaicFile.ts";
import { collapseNodesByPath, federate } from "../src/MosaicFileOperations.ts";
import { Type } from "../src/MosaicIndexFile.ts";
import {
    MOSAIC_NAMESPACE, checkOneChain, headOf, isUuid, nameUuid, orderSections, rebaseOnto, type Versioned,
} from "../src/Versions.ts";

const T = nameUuid("test/tessera");
const U = nameUuid("test/other tessera");
const v = (name: string) => nameUuid(`test/version/${name}`);

/** A section header, as much of one as ordering looks at. */
const section = (tessera: string, name: string, on?: string): Versioned & { name: string } => ({
    name,
    header: { id: tessera, version: v(name), ...(on !== undefined ? { previousVersion: v(on) } : {}) },
});
const names = (sections: Array<{ name: string }>) => sections.map(one => one.name);

// --- the chain decides ----------------------------------------------------------------

test("a tessera's sections are ordered by their chain, not by where they were written", () => {
    const written = [section(T, "3", "2"), section(T, "1"), section(T, "2", "1")];
    assert.deepEqual(names(orderSections(written)), ["1", "2", "3"]);
    assert.deepEqual(names(written), ["3", "1", "2"], "the list given is left alone");
});

test("between tesserae the order written stands: each keeps the places it was written in", () => {
    const written = [section(T, "t2", "t1"), section(U, "u1"), section(T, "t1"), section(U, "u2", "u1")];
    assert.deepEqual(names(orderSections(written)), ["t1", "u1", "t2", "u2"]);
});

test("versions made on the same one come further-along first, then by version id, wherever they were written", () => {
    const [low, high] = ["x", "y"].sort((a, b) => (v(a) < v(b) ? -1 : 1));
    const one = orderSections([section(T, high!, "base"), section(T, "base"), section(T, low!, "base"), section(T, "after", high!)]);
    const other = orderSections([section(T, low!, "base"), section(T, "after", high!), section(T, high!, "base"), section(T, "base")]);
    assert.deepEqual(names(one), ["base", low, high, "after"]);
    assert.deepEqual(names(other), ["base", low, high, "after"]);
});

test("a tessera's versions that start from two places are two chains, and are refused", () => {
    // A first version's chain, and one made on a version the file does not hold.
    assert.throws(() => checkOneChain([section(T, "1"), section(T, "2", "1"), section(T, "4", "3")]), /not one chain/);
    // Two made on different missing versions.
    assert.throws(() => checkOneChain([section(T, "2", "1"), section(T, "4", "3")]), /not one chain/);
    // A circle.
    assert.throws(() => checkOneChain([section(T, "1"), section(T, "a", "b"), section(T, "b", "a")]), /not one chain|circle/);
});

test("one chain may fork, start on a version the file does not hold, or hold several tesserae", () => {
    assert.doesNotThrow(() => checkOneChain([section(T, "1"), section(T, "x", "1"), section(T, "y", "1"), section(T, "z", "x")]));
    assert.doesNotThrow(() => checkOneChain([section(T, "a"), section(T, "b")]), "two first versions are concurrent");
    assert.doesNotThrow(() => checkOneChain([section(T, "2", "1"), section(T, "3", "1"), section(T, "4", "2")]), "made on a missing one");
    assert.doesNotThrow(() => checkOneChain([section(T, "1"), section(U, "u", "gone")]), "each tessera its own chain");
});

test("collapsing a history with a gap in it still leaves one chain", async () => {
    const file = new MosaicFile();
    file.index.componentTables.push({ filename: "test::mark.ndjson", type: Type.Ndjson, schema: { type: "object" } });
    file.serializedComponents.set("test::mark", ['{"at":1}', '{"at":2}', '{"at":3}']);
    const header = (name: string, on?: string) =>
        ({ id: T, version: v(name), ...(on ? { previousVersion: v(on) } : {}), message: "", author: "", timestamp: "", application: "" });
    const sets = (ref: string, index: number) => [{ id: "n", components: [{ type: "test::mark", id: ref, index }] }];
    file.index.sections.push(
        { header: header("1"), nodes: sets("x", 0) },       // still leading
        { header: header("2", "1"), nodes: sets("y", 1) },  // superseded by 3, so dropped
        { header: header("3", "2"), nodes: sets("y", 2) },
    );

    const collapsed = federate(new MosaicFile(), file, false);
    assert.deepEqual(collapsed.index.sections.map(one => one.header.version), [v("1"), v("3")]);
    assert.equal(collapsed.index.sections[1]!.header.previousVersion, v("1"), "made on the one left before it");
    assert.equal(file.index.sections[2]!.header.previousVersion, v("2"), "what was collapsed is left as it was");
    await LoadMosaicFile(await WriteMosaicFile(collapsed));
});

test("loading a file whose versions of one tessera are two chains fails, saying so", async () => {
    const file = new MosaicFile();
    const header = (name: string, on?: string) =>
        ({ id: T, version: v(name), ...(on ? { previousVersion: v(on) } : {}), message: "", author: "", timestamp: "", application: "" });
    file.index.sections.push({ header: header("1"), nodes: [] }, { header: header("4", "3"), nodes: [] });
    await assert.rejects(LoadMosaicFile(await WriteMosaicFile(file)), /not one chain/);
});

test("versions made on the same missing one are ordered by version id, not by arrival", () => {
    const [low, high] = ["p", "q"].sort((a, b) => (v(a) < v(b) ? -1 : 1));
    assert.deepEqual(names(orderSections([section(T, high!, "gone"), section(T, low!, "gone")])), [low, high]);
});

test("copies of one version stay together where it goes, so an extended history merged with its original reads right", () => {
    const original = [section(T, "1"), section(T, "2", "1")];
    const extended = [section(T, "1"), section(T, "2", "1"), section(T, "3", "2")];
    const merged = orderSections([...original, ...extended]);
    assert.deepEqual(names(merged), ["1", "1", "2", "2", "3"]);
});

test("two first versions of one tessera are concurrent: ordered by version id, wherever they were written", () => {
    const [low, high] = ["b", "a"].sort((x, y) => (v(x) < v(y) ? -1 : 1));
    assert.deepEqual(names(orderSections([section(T, high!), section(T, low!)])), [low, high]);
    assert.deepEqual(names(orderSections([section(T, low!), section(T, high!)])), [low, high]);
});

test("the head is the newest version of a tessera, or of whatever wrote last", () => {
    const ordered = orderSections([section(T, "1"), section(U, "u"), section(T, "2", "1")]);
    assert.equal(headOf(ordered)!.name, "2");
    assert.equal(headOf(ordered, U)!.name, "u");
    assert.equal(headOf(ordered, nameUuid("nobody")), undefined);
});

test("rebasing makes a run new versions of a tessera, one line, on top of a version", () => {
    const run = [section(U, "a"), section(U, "b", "a"), section(U, "c", "a")];
    const before = run.map(one => one.header.version);
    rebaseOnto(run, T, v("head"));

    assert.ok(run.every(one => one.header.id === T));
    assert.ok(run.every(one => isUuid(one.header.version) && !before.includes(one.header.version)), "new versions");
    assert.deepEqual(run.map(one => one.header.previousVersion),
        [v("head"), run[0]!.header.version, run[1]!.header.version], "one line, on the head");

    rebaseOnto(run, T, undefined);
    assert.equal(run[0]!.header.previousVersion, undefined, "on nothing, a first version");
});

// --- in a file ------------------------------------------------------------------------

test("a file whose sections are written out of order reads as its chain says", async () => {
    const file = new MosaicFile();
    file.index.componentTables.push({ filename: "test::mark.ndjson", type: Type.Ndjson, schema: { type: "object" } });
    file.serializedComponents.set("test::mark", [JSON.stringify({ at: "first" }), JSON.stringify({ at: "second" })]);
    const node = (index: number) => [{ id: "n", components: [{ type: "test::mark", id: "mark", index }] }];
    // The second version written first: position would let the first version win.
    file.index.sections.push(
        { header: { id: T, version: v("second"), previousVersion: v("first"), message: "", author: "", timestamp: "", application: "" }, nodes: node(1) },
        { header: { id: T, version: v("first"), message: "", author: "", timestamp: "", application: "" }, nodes: node(0) },
    );

    const read = await LoadMosaicFile(await WriteMosaicFile(file));
    assert.deepEqual(read.index.sections.map(one => one.header.version), [v("first"), v("second")]);
    const mark = collapseNodesByPath(read).get("n")!.components![0]!;
    assert.deepEqual(JSON.parse(read.readRawComponent("test::mark", mark.index!)), { at: "second" });
});

// --- name-based ids -------------------------------------------------------------------

test("a name-based id is an RFC 4122 version 5 uuid", () => {
    const v5 = (namespace: string, name: string) => {
        const bytes = createHash("sha1").update(Buffer.concat([
            Buffer.from(namespace.replace(/-/g, ""), "hex"), Buffer.from(name, "utf8"),
        ])).digest().subarray(0, 16);
        bytes[6] = (bytes[6]! & 0x0f) | 0x50;
        bytes[8] = (bytes[8]! & 0x3f) | 0x80;
        const hex = bytes.toString("hex");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
    for (const name of ["", "tessera/house", "x".repeat(55), "x".repeat(56), "x".repeat(64), "ünïcode ✓", "y".repeat(500)]) {
        assert.equal(nameUuid(name), v5(MOSAIC_NAMESPACE, name), JSON.stringify(name.slice(0, 12)));
    }
    // The namespace is itself the version 5 id of the project, in the URL namespace.
    assert.equal(nameUuid("https://github.com/tomvandig/mosaic", "6ba7b811-9dad-11d1-80b4-00c04fd430c8"), MOSAIC_NAMESPACE);
});
