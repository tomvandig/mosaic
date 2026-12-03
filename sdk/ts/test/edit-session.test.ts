import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LoadMosaicFile } from "../src/MosaicFile.ts";
import { CORE_SCHEMAS } from "../src/core/schemas.ts";
import { ArchiveSource, versionFrom, type LoadedTessera } from "../src/viewer/ArchiveSource.ts";
import { loadArchive, type Fetcher } from "../src/viewer/FetchArchives.ts";
import { BroadcastTransport } from "../src/viewer/collab/BroadcastTransport.ts";
import {
    EDIT_APPLICATION, EditSession, LocalTransport, editFile, opsOf, readEdit,
    type Edit, type EditContext, type EditOp, type EditTransport,
} from "../src/viewer/collab/EditSession.ts";
import { WriteMosaicFile } from "../src/MosaicFile.ts";
import { nameUuid } from "../src/Versions.ts";
import { DATA_DIR } from "./fixtures.ts";

const NODE = "70000000-7000-4000-8000-700000000003";
const move = (node: string, x: number): EditOp => ({ node, type: "core::transform", value: { translation: [x, 0, 0] } });

/** The tessera every edit here is a version of, and the version they all start from. */
const TESSERA = nameUuid("test/edited");
const BASE = nameUuid("test/edited/base");
/** A version id for a name, so tests can say "a1" and mean one version. */
const v = (name: string) => nameUuid(`test/edited/${name}`);

const schemas = {
    referenceOf: () => "transform",
    schemaOf: (_node: string, type: string) => (CORE_SCHEMAS as Record<string, unknown>)[type],
};

/** An edit as another participant would have sent it: version `name`, made on `on`. */
async function sent(author: string, name: string, on: string | undefined, ops: EditOp[]): Promise<Uint8Array> {
    return WriteMosaicFile(editFile(
        { id: v(name), tessera: TESSERA, ...(on ? { previousVersion: on } : {}), author, time: "2026-11-10T00:00:00Z", message: "" },
        ops, { headOf: () => undefined, ...schemas }));
}

/**
 * A participant that just records what it is given. Its archive holds every edit it has
 * seen over BASE, so its next edit is made on the newest of them.
 */
function participant(author: string, transport: EditTransport) {
    const applied: Array<{ edit: Edit; remote: boolean }> = [];
    let session: EditSession;
    const context: EditContext = {
        headOf: () => ({ tessera: TESSERA, version: session.edits().at(-1)?.id ?? BASE }),
        ...schemas,
    };
    session = new EditSession({ author, transport, context, apply: (edit, remote) => applied.push({ edit, remote }) });
    return { session, applied };
}

// --- an edit is an archive -------------------------------------------------------

test("an edit travels as a .tsr of one section, a version of the archive, and reads back as it was made", async () => {
    const one = participant("tab-a", new LocalTransport());
    await one.session.join();
    const made = await one.session.make([move(NODE, 4)], "moved a box");

    // A real archive: anything that reads .tsr files can read it.
    const file = await LoadMosaicFile(made.bytes);
    assert.equal(file.index.sections.length, 1);
    const header = file.index.sections[0]!.header;
    assert.equal(header.application, EDIT_APPLICATION);
    assert.equal(header.author, "tab-a");
    assert.equal(header.id, TESSERA, "a version of the archive's tessera");
    assert.equal(header.version, made.id);
    assert.equal(header.previousVersion, BASE, "made on the newest version there was");
    assert.equal(header.message, "moved a box");
    assert.deepEqual(file.index.componentTables.map(table => table.filename), ["core::transform.ndjson"]);

    const read = await readEdit(made.bytes);
    assert.equal(read.id, made.id);
    assert.equal(read.previousVersion, BASE);
    assert.deepEqual(opsOf(read), [move(NODE, 4)]);
    assert.deepEqual(one.applied.map(one => one.remote), [false]);
});

test("an edit that arrives twice is applied once", async () => {
    const one = participant("x", new LocalTransport());
    const bytes = await sent("a", "a1", BASE, [move(NODE, 1)]);
    assert.equal(await one.session.receive(bytes), true);
    assert.equal(await one.session.receive(bytes), false);
    assert.equal(one.applied.length, 1);
});

test("an edit made after seeing another is made on it", async () => {
    const one = participant("a", new LocalTransport());
    await one.session.receive(await sent("z", "z1", BASE, [move(NODE, 1)]));
    const made = await one.session.make([move(NODE, 2)]);
    assert.equal(made.previousVersion, v("z1"));
});

test("edits are listed in the order of their chain, whatever order they came in", async () => {
    const one = participant("x", new LocalTransport());
    // a2 is made on a1, which arrives after it; b1 was made on BASE alongside a1.
    await one.session.receive(await sent("a", "a2", v("a1"), [move(NODE, 2)]));
    await one.session.receive(await sent("b", "b1", BASE, [move(NODE, 9)]));
    await one.session.receive(await sent("a", "a1", BASE, [move(NODE, 1)]));

    const [first, second] = [v("a1"), v("b1")].sort();
    assert.deepEqual(one.session.edits().map(edit => edit.id), [first, second, v("a2")],
        "a1 and b1 side by side, by version id; a2 after a1");
});

// --- into an archive -----------------------------------------------------------------

const serve: Fetcher = async url => new Uint8Array(fs.readFileSync(url));
const DIR = DATA_DIR.split(path.sep).join("/");

async function opened(archive: string): Promise<{ source: ArchiveSource; url: string; head: string }> {
    const graph = new Map();
    const { top } = await loadArchive(DIR, archive, serve, [], graph);
    const loaded: LoadedTessera[] = [{ id: "t", name: archive.replace(/\.tsr$/, ""), versions: [versionFrom(graph, top, { versionId: "v" })] }];
    const source = new ArchiveSource(loaded);
    return { source, url: top, head: source.headOf(top)!.version };
}

const boxes = () => opened("typed-boxes.tsr");

/** An edit to an archive, as a participant would have made it: version `name`, made on `on`. */
async function editOf(archive: { source: ArchiveSource; url: string }, author: string, name: string, on: string, ops: EditOp[]) {
    const tessera = archive.source.headOf(archive.url)!.tessera;
    return readEdit(await WriteMosaicFile(editFile(
        { id: v(name), tessera, previousVersion: on, author, time: "2026-11-10T00:00:00Z", message: "" },
        ops, { headOf: () => undefined, ...schemas })));
}

test("the newest edit shows, whatever order the edits arrive in, and the archives come out the same", async () => {
    const forwards = await boxes();
    const backwards = await boxes();
    const edits = [
        await editOf(forwards, "a", "a1", forwards.head, [move(NODE, 1)]),
        await editOf(forwards, "b", "b2", v("a1"), [move(NODE, 2)]),
        await editOf(forwards, "a", "a3", v("b2"), [move(NODE, 3)]),
    ];

    for (const edit of edits) forwards.source.addEdit(forwards.url, edit.file);
    // Backwards, each waits for the one it was made on, and the last to arrive lets all in.
    const went = [...edits].reverse().map(edit => backwards.source.addEdit(backwards.url, edit.file));
    assert.deepEqual(went.map(added => added.length), [0, 0, 3]);

    assert.deepEqual(forwards.source.valueOf(forwards.url, NODE, "core::transform"), { translation: [3, 0, 0] });
    assert.deepEqual(backwards.source.valueOf(backwards.url, NODE, "core::transform"), { translation: [3, 0, 0] });

    // The same sections in the same order: each edit is a section of its own, in its chain.
    const sections = (one: { source: ArchiveSource; url: string }) =>
        JSON.parse(one.source.filesOf(one.url)!.files["index.json"]!).sections
            .filter((section: { header: { application: string } }) => section.header.application === EDIT_APPLICATION)
            .map((section: { header: { version: string } }) => section.header.version);
    assert.deepEqual(sections(forwards), [v("a1"), v("b2"), v("a3")]);
    assert.deepEqual(sections(backwards), [v("a1"), v("b2"), v("a3")]);
});

test("of two edits made at once, the same one wins wherever they arrive", async () => {
    const one = await boxes();
    const other = await boxes();
    const left = await editOf(one, "a", "left", one.head, [move(NODE, 1)]);
    const right = await editOf(one, "b", "right", one.head, [move(NODE, 2)]);

    one.source.addEdit(one.url, left.file);
    one.source.addEdit(one.url, right.file);
    other.source.addEdit(other.url, right.file);
    other.source.addEdit(other.url, left.file);

    // Both made on the same version: the greater version id comes later, and wins.
    const winner = v("left") > v("right") ? 1 : 2;
    assert.deepEqual(one.source.valueOf(one.url, NODE, "core::transform"), { translation: [winner, 0, 0] });
    assert.deepEqual(other.source.valueOf(other.url, NODE, "core::transform"), { translation: [winner, 0, 0] });
});

test("an edit already in the archive is not added again", async () => {
    const archive = await boxes();
    const edit = await editOf(archive, "a", "a1", archive.head, [move(NODE, 1)]);
    assert.equal(archive.source.addEdit(archive.url, edit.file).length, 1);
    assert.equal(archive.source.addEdit(archive.url, edit.file).length, 0);
});

test("an edit made on a version the archive does not have waits, and goes in with that version", async () => {
    const archive = await boxes();
    const before = archive.source.valueOf(archive.url, NODE, "core::transform");
    const second = await editOf(archive, "b", "second", v("first"), [move(NODE, 2)]);
    const first = await editOf(archive, "a", "first", archive.head, [move(NODE, 1)]);

    // Not beside the archive's chain: the archive is one chain, so it waits.
    assert.deepEqual(archive.source.addEdit(archive.url, second.file), []);
    assert.deepEqual(archive.source.valueOf(archive.url, NODE, "core::transform"), before);
    assert.equal(archive.source.addEdit(archive.url, second.file).length, 0, "waiting already");

    const added = archive.source.addEdit(archive.url, first.file);
    assert.deepEqual(added, [first.file, second.file], "the one it waited for, then it");
    assert.deepEqual(archive.source.valueOf(archive.url, NODE, "core::transform"), { translation: [2, 0, 0] });
});

test("a delete travels as a DELETE reference with no row, and reads back as it was made", async () => {
    const remove: EditOp = { node: NODE, type: "core::child", value: undefined, ref: "child-id", delete: true };
    const edit = await readEdit(await sent("a", "a1", BASE, [remove]));

    const reference = edit.file.index.sections[0]!.nodes[0]!.components![0]!;
    assert.equal(reference.type, "core::child");
    assert.equal(reference.id, "child-id");
    assert.equal(reference.operation, "DELETE");
    assert.equal(reference.index, undefined, "a delete points at no row");
    assert.deepEqual(edit.file.index.componentTables, [], "a delete carries no value, so no table");
    assert.deepEqual(opsOf(edit), [remove]);
});

test("deleting a child link takes the part out of its parent, and leaves the rest", async () => {
    // A glTF hierarchy converted to Mosaic, as the docs' car is: one node per part.
    const archive = await opened("gltf-box-hierarchy.tsr");
    const versions = [{ tesseraId: "t", versionId: "v" }];
    const before = await archive.source.scene({ versions });
    const [parentId, parent] = Object.entries(before.nodes).find(([, node]) => node.children.length > 0)!;
    const [gone, ...kept] = parent.children;

    const edit = await editOf(archive, "a", "a1", archive.head, [
        { node: parentId, type: "core::child", value: undefined, ref: gone!, delete: true },
    ]);
    archive.source.addEdit(archive.url, edit.file);

    const after = await archive.source.scene({ versions });
    assert.deepEqual(after.nodes[parentId]!.children, kept);
});

test("deleting every component of a node leaves it nothing to draw, and leaves its children alone", async () => {
    const archive = await opened("gltf-box-hierarchy.tsr");
    const { source, url } = archive;
    const versions = [{ tesseraId: "t", versionId: "v" }];
    const before = await source.scene({ versions });
    // A root that holds others: there is no parent to take it out of.
    const nodeId = before.roots.find(id => before.nodes[id]!.children.length > 0)!;
    const children = before.nodes[nodeId]!.children;
    const components = source.componentsOf(url, nodeId);
    assert.ok(components.some(one => one.type === "core::child"), "its links to its children are components of it");

    const edit = await editOf(archive, "a", "a1", archive.head,
        components.map(one => ({ node: nodeId, type: one.type, value: undefined, ref: one.id, delete: true as const })));
    source.addEdit(url, edit.file);

    assert.deepEqual(source.componentsOf(url, nodeId), []);
    // The children are still there, each with everything it had.
    for (const child of children) {
        assert.deepEqual(source.componentsOf(url, child).length, before.nodes[child]!.components.length);
    }
});

test("an edit replaces the component the node already has rather than adding one beside it", async () => {
    const { source, url, head } = await boxes();
    const reference = source.referenceOf(url, NODE, "core::transform");
    const edit = editFile(
        { id: v("e"), tessera: source.headOf(url)!.tessera, previousVersion: head, author: "a", time: "", message: "" },
        [move(NODE, 5)],
        {
            headOf: () => source.headOf(url),
            referenceOf: (node, type) => source.referenceOf(url, node, type),
            schemaOf: (_node, type) => source.schemaOf(url, type),
        });
    assert.equal(edit.index.sections[0]!.nodes[0]!.components![0]!.id, reference);
    source.addEdit(url, edit);
    assert.deepEqual(source.valueOf(url, NODE, "core::transform"), { translation: [5, 0, 0] });
});

// --- between tabs ----------------------------------------------------------------
// Node has BroadcastChannel too, and it behaves as a browser's does between tabs.

test("tabs on one channel see each other's edits", async t => {
    const channel = "test-" + crypto.randomUUID();
    const a = participant("a", new BroadcastTransport(channel, { wait: 50 }));
    const b = participant("b", new BroadcastTransport(channel, { wait: 50 }));
    t.after(() => { a.session.leave(); b.session.leave(); });
    await Promise.all([a.session.join(), b.session.join()]);

    await a.session.make([move(NODE, 4)]);
    await new Promise(resolve => setTimeout(resolve, 100));

    assert.equal(b.applied.length, 1);
    assert.equal(b.applied[0]!.remote, true);
    assert.deepEqual(opsOf(b.applied[0]!.edit), [move(NODE, 4)]);
});

test("a tab that joins late catches up from the others", async t => {
    const channel = "test-" + crypto.randomUUID();
    const a = participant("a", new BroadcastTransport(channel, { wait: 50 }));
    const b = participant("b", new BroadcastTransport(channel, { wait: 50 }));
    t.after(() => { a.session.leave(); b.session.leave(); });

    await a.session.join();
    await b.session.join();
    await a.session.make([move(NODE, 1)]);
    await b.session.make([move(NODE, 2)]);
    await new Promise(resolve => setTimeout(resolve, 100));

    const late = participant("c", new BroadcastTransport(channel, { wait: 150 }));
    t.after(() => late.session.leave());
    const caught = await late.session.join();

    assert.equal(caught, 2);
    assert.deepEqual(late.session.edits().map(edit => edit.id), a.session.edits().map(edit => edit.id));
    assert.deepEqual(late.session.edits().map(edit => edit.id), b.session.edits().map(edit => edit.id));
});
