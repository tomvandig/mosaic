import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { serve, unimplementedOperations, API_ROUTES, type RunningServer } from "../src/api/index.ts";
import { CreateTesseraVersionResponseState, MosaicFileDownloadType } from "../src/api/MosaicApiTypes.ts";
import { LoadMosaicFile, MosaicFile, WriteMosaicFile } from "../src/MosaicFile.ts";
import { importedVersion } from "../src/api/Store.ts";
import { rebaseOnto } from "../src/Versions.ts";
import { packMosaicSource } from "../src/MosaicPack.ts";
import { readExample, resolveExampleSchema } from "./fixtures.ts";

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-api-"));
}

/** A server on a scratch database, with the calls the tests make wrapped up. */
async function withServer(): Promise<{
    server: RunningServer;
    dir: string;
    get(route: string): Promise<{ status: number; body: any }>;
    send(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }>;
    put(route: string, bytes: Buffer): Promise<{ status: number; body: any }>;
    bytes(route: string): Promise<{ status: number; buffer: Buffer }>;
}> {
    const dir = tempDir();
    const server = await serve({ database: path.join(dir, "api.duckdb") });

    const call = async (method: string, route: string, init: RequestInit = {}) => {
        const response = await fetch(`${server.url}${route}`, { method, ...init });
        const text = await response.text();
        return { status: response.status, body: text.length > 0 ? JSON.parse(text) : undefined };
    };

    return {
        server, dir,
        get: route => call("GET", route),
        send: (method, route, body) => call(method, route, body === undefined ? {} : {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
        }),
        put: (route, bytes) => call("PUT", route, { body: new Uint8Array(bytes) }),
        async bytes(route) {
            const response = await fetch(`${server.url}${route}`, { method: "PUT" });
            return { status: response.status, buffer: Buffer.from(await response.arrayBuffer()) };
        },
    };
}

async function archiveBytes(name: string): Promise<Buffer> {
    return Buffer.from(await packMosaicSource(readExample(name), resolveExampleSchema));
}

/**
 * An example archive made into versions of a tessera, as a client does before publishing:
 * every section a new version of it, one after another, the first made on `onto`.
 */
async function versionsOf(example: string, tesseraId: string, onto?: string): Promise<{ bytes: Buffer; versions: string[] }> {
    const file = await LoadMosaicFile(await archiveBytes(example));
    rebaseOnto(file.index.sections, tesseraId, onto);
    return {
        bytes: Buffer.from(await WriteMosaicFile(file)),
        versions: file.index.sections.map(section => section.header.version),
    };
}

/** Uploads bytes into a fresh blob for a tessera. */
async function uploaded(api: Awaited<ReturnType<typeof withServer>>, tesseraId: string, bytes: Buffer) {
    const reserved = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/upload-mosaic-blob-url`);
    await api.put(`/mosaic-api/upload/${reserved.body.blobId}`, bytes);
    return { blobId: reserved.body.blobId as string, putURL: reserved.body.putURL as string };
}

/** Publishes an example as the next versions of a tessera, made on `onto`. */
async function publish(api: Awaited<ReturnType<typeof withServer>>, tesseraId: string, example: string, onto?: string) {
    const { bytes, versions } = await versionsOf(example, tesseraId, onto);
    const { blobId } = await uploaded(api, tesseraId, bytes);
    const created = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/versions`, { blobId });
    return { created, versions, blobId };
}

/** Creates a tessera and uploads an archive of its first versions into a blob for it. */
async function tesseraWithBlob(api: Awaited<ReturnType<typeof withServer>>, example = "house-v1") {
    const tesseraId = randomUUID();
    await api.send("POST", "/mosaic-api/tesserae", { id: tesseraId, name: "House" });

    const { bytes, versions } = await versionsOf(example, tesseraId);
    const { blobId, putURL } = await uploaded(api, tesseraId, bytes);

    return { tesseraId, blobId, putURL, bytes, versions };
}

// ---------------------------------------------------------------------------
// The spec and the server
// ---------------------------------------------------------------------------

test("every operation in the spec has a handler", () => {
    // The SPARQL, types and node-by-path operations have handlers too; they answer 501 until written.
    assert.deepEqual(unimplementedOperations(), []);
    assert.equal(API_ROUTES.length, 15);
    assert.ok(API_ROUTES.some(route => route.operationId === "TesseraVersionRoutes_fetchNodes"));
});

test("the routes come from the spec, braces and all", () => {
    const byId = Object.fromEntries(API_ROUTES.map(route => [route.operationId, route]));

    assert.equal(byId.Tesserae_tesserae!.path, "/mosaic-api/tesserae");
    assert.equal(byId.Tesserae_tesserae!.method, "GET");
    assert.deepEqual(byId.TesseraVersionRoutes_get_tessera_version!.pathParameters, ["tesseraId", "versionId"]);
    assert.deepEqual(byId.TesseraVersionRoutes_tessera_Mosaic!.queryParameters, [{ name: "downloadType", required: true }]);
    assert.equal(byId.Tesserae_createTessera!.hasBody, true);
});

test("the SPARQL operations follow the protocol's shape", () => {
    const byId = Object.fromEntries(API_ROUTES.map(route => [route.operationId, route]));
    const get = byId.TesseraVersionRoutes_sparqlQuery!;
    const post = byId.TesseraVersionRoutes_sparqlQueryPost!;

    assert.equal(get.path, "/mosaic-api/tesserae/{tesseraId}/versions/{versionId}/sparql");
    assert.equal(post.path, get.path);
    assert.equal(get.method, "GET");
    assert.equal(post.method, "POST");
    // The dataset parameters are shared, and come through the reference they are emitted as.
    assert.deepEqual(get.queryParameters, [
        { name: "default-graph-uri", required: false },
        { name: "named-graph-uri", required: false },
        { name: "query", required: true },
    ]);
    assert.deepEqual(post.queryParameters, get.queryParameters.slice(0, 2));
    assert.equal(get.hasBody, false);
    assert.equal(post.hasBody, true);
});

test("the node route takes a path of any number of segments", () => {
    const route = API_ROUTES.find(entry => entry.operationId === "TesseraVersionRoutes_nodeAtPath")!;

    assert.equal(route.path, "/mosaic-api/tesserae/{tesseraId}/versions/{versionId}/node/{path}");
    assert.equal(route.method, "GET");
    assert.deepEqual(route.pathParameters, ["tesseraId", "versionId", "path"]);
    assert.deepEqual(route.reservedPathParameters, ["path"]);
});

test("a node path of several segments reaches its handler, which reads the format off the extension", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);
        const node = `/mosaic-api/tesserae/${tesseraId}/versions/${versions[0]}/node`;

        // The shape a 3D Tiles content template produces, extension and all.
        for (const route of [`${node}/content/3_5_2.glb`, `${node}/root/parent/child.gltf`, `${node}/root.glb`]) {
            const asked = await api.get(route);
            assert.equal(asked.status, 501, route);
            assert.match(asked.body.error, /not implemented/);
        }

        // The extension is the format, so leaving it out or naming another is the client's mistake.
        for (const [route, said] of [[`${node}/root/parent`, /ends in the format/], [`${node}/root.obj`, /"\.obj" is not a format/]] as const) {
            const asked = await api.get(route);
            assert.equal(asked.status, 400, route);
            assert.match(asked.body.error, said);
            assert.deepEqual([...asked.body.supported].sort(), ["glb", "gltf"]);
        }

        // A dot in an earlier segment is part of a name, not an extension.
        assert.equal((await api.get(`${node}/v1.2/child`)).status, 400);

        // Nothing after /node is not a path.
        assert.equal((await api.get(`${node}/`)).status, 404);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("an unknown path is a 404 and a wrong method is a 405", async () => {
    const api = await withServer();
    try {
        assert.equal((await api.get("/mosaic-api/nope")).status, 404);
        assert.equal((await api.send("DELETE", "/mosaic-api/tesserae")).status, 405);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Tesserae
// ---------------------------------------------------------------------------

test("a tessera can be created, listed, fetched and deleted", async () => {
    const api = await withServer();
    try {
        assert.deepEqual((await api.get("/mosaic-api/tesserae")).body, []);

        const id = randomUUID();
        assert.equal((await api.send("POST", "/mosaic-api/tesserae", { id, name: "House" })).status, 200);

        const listed = await api.get("/mosaic-api/tesserae");
        assert.deepEqual(listed.body, [{ id, name: "House", latestVersion: "" }]);

        const details = await api.get(`/mosaic-api/tesserae/${id}`);
        assert.deepEqual(details.body, { id, name: "House", history: [] });

        assert.equal((await api.send("DELETE", `/mosaic-api/tesserae/${id}`)).status, 200);
        assert.deepEqual((await api.get("/mosaic-api/tesserae")).body, []);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a tessera that is not there is a 404, and a duplicate is a 400", async () => {
    const api = await withServer();
    try {
        const missing = await api.get(`/mosaic-api/tesserae/${randomUUID()}`);
        assert.equal(missing.status, 404);
        assert.match(missing.body.error, /No tessera/);

        const id = randomUUID();
        await api.send("POST", "/mosaic-api/tesserae", { id, name: "One" });
        const again = await api.send("POST", "/mosaic-api/tesserae", { id, name: "Two" });
        assert.equal(again.status, 400);
        assert.match(again.body.error, /already exists/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Blobs
// ---------------------------------------------------------------------------

test("a blob url is handed out, uploaded to, and read back byte for byte", async () => {
    const api = await withServer();
    try {
        const { tesseraId, blobId, putURL, bytes } = await tesseraWithBlob(api);
        assert.equal(putURL, `${api.server.url}/mosaic-api/upload/${blobId}`);

        const downloaded = await api.bytes(`/mosaic-api/download/${blobId}`);

        assert.equal(downloaded.status, 200);
        assert.deepEqual([...downloaded.buffer], [...bytes], "what came back is what went up");

        // And it really is an archive, of versions of the tessera.
        const file = await LoadMosaicFile(downloaded.buffer);
        assert.equal(file.index.sections[0]!.header.id, tesseraId);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a blob nobody uploaded is a 404", async () => {
    const api = await withServer();
    try {
        assert.equal((await api.bytes(`/mosaic-api/download/${randomUUID()}`)).status, 404);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

test("a version is created from an uploaded blob, and shows up in the tessera's history", async () => {
    const api = await withServer();
    try {
        const { tesseraId, blobId, versions } = await tesseraWithBlob(api);
        const versionId = versions.at(-1)!;

        // The archive says which versions it holds; the command only says where it is.
        const created = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/versions`, { blobId });

        assert.equal(created.status, 200);
        assert.equal(created.body.state, CreateTesseraVersionResponseState.Ok);
        assert.deepEqual(created.body.validationErrors, []);

        // The provenance came off the archive's newest section.
        const version = await api.get(`/mosaic-api/tesserae/${tesseraId}/versions/${versionId}`);
        assert.equal(version.body.tesseraId, tesseraId);
        assert.equal(version.body.previousVersionId, undefined, "a first version is made on nothing");
        assert.equal(version.body.provenance.author, "ada@example.com");
        assert.equal(version.body.provenance.message, "Initial two walls");

        const details = await api.get(`/mosaic-api/tesserae/${tesseraId}`);
        assert.equal(details.body.history.length, 1);

        const listed = await api.get("/mosaic-api/tesserae");
        assert.equal(listed.body[0].latestVersion, versionId);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a version made on anything but the newest one is OUT_OF_DATE", async () => {
    const api = await withServer();
    try {
        const tesseraId = randomUUID();
        await api.send("POST", "/mosaic-api/tesserae", { id: tesseraId, name: "House" });
        const first = await publish(api, tesseraId, "house-v1");
        const base = first.versions.at(-1)!;

        // Two people make the next version on the same one; the first to publish wins.
        const theirs = await publish(api, tesseraId, "house-v2", base);
        assert.equal(theirs.created.body.state, CreateTesseraVersionResponseState.Ok);

        const ours = await publish(api, tesseraId, "house-v2", base);
        assert.equal(ours.created.body.state, CreateTesseraVersionResponseState.OutOfDate);
        assert.match(ours.created.body.validationErrors[0], new RegExp(`on version ${theirs.versions.at(-1)}`));

        // Made on the version it is actually on, it goes in.
        const again = await publish(api, tesseraId, "house-v2", theirs.versions.at(-1));
        assert.equal(again.created.body.state, CreateTesseraVersionResponseState.Ok);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("publishing the same versions again changes nothing", async () => {
    const api = await withServer();
    try {
        const { tesseraId, blobId, versions } = await tesseraWithBlob(api);
        for (let i = 0; i < 2; i++) {
            const created = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/versions`, { blobId });
            assert.equal(created.body.state, CreateTesseraVersionResponseState.Ok);
        }
        const details = await api.get(`/mosaic-api/tesserae/${tesseraId}`);
        assert.deepEqual(details.body.history.map((version: any) => version.versionId), versions);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a section of another tessera, or made on a version this one lacks, is a VALIDATION_ERROR", async () => {
    const api = await withServer();
    try {
        const tesseraId = randomUUID();
        await api.send("POST", "/mosaic-api/tesserae", { id: tesseraId, name: "House" });

        const elsewhere = await versionsOf("house-v1", randomUUID());
        const foreign = await uploaded(api, tesseraId, elsewhere.bytes);
        const refused = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/versions`, { blobId: foreign.blobId });
        assert.equal(refused.body.state, CreateTesseraVersionResponseState.ValidationError);
        assert.match(refused.body.validationErrors[0], /not of this tessera/);

        const stray = await publish(api, tesseraId, "house-v1", randomUUID());
        assert.equal(stray.created.body.state, CreateTesseraVersionResponseState.ValidationError);
        assert.match(stray.created.body.validationErrors[0], /which this tessera does not have/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("every section is a version, and each reads as far as itself", async () => {
    const api = await withServer();
    try {
        const { tesseraId, all } = await tesseraWithHistory(api);
        const details = await api.get(`/mosaic-api/tesserae/${tesseraId}`);
        assert.deepEqual(details.body.history.map((version: any) => version.versionId), all);
        assert.deepEqual(details.body.history.map((version: any) => version.previousVersionId), [undefined, ...all.slice(0, -1)]);

        // Each version's history holds it and what came before it, and nothing after.
        for (const [at, versionId] of all.entries()) {
            const asked = await api.send("PUT",
                `/mosaic-api/tesserae/${tesseraId}/versions/${versionId}/download-mosaic?downloadType=${MosaicFileDownloadType.WholeTesseraHistoryIntact}`);
            const file = await LoadMosaicFile((await api.bytes(asked.body.blobUrl.replace(api.server.url, ""))).buffer);
            assert.deepEqual(file.index.sections.map(section => section.header.version), all.slice(0, at + 1));
        }

        // Just one version is its one section, which says what it was made on.
        const asked = await api.send("PUT",
            `/mosaic-api/tesserae/${tesseraId}/versions/${all[1]}/download-mosaic?downloadType=${MosaicFileDownloadType.JustThisVersion}`);
        const alone = await LoadMosaicFile((await api.bytes(asked.body.blobUrl.replace(api.server.url, ""))).buffer);
        assert.deepEqual(alone.index.sections.map(section => [section.header.version, section.header.previousVersion]), [[all[1], all[0]]]);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("an import uri in the API's own address names a tessera, and maybe one version of it", () => {
    const t = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const v = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    assert.deepEqual(importedVersion(`https://example.com/mosaic-api/tesserae/${t}/versions/${v}`), { tesseraId: t, versionId: v });
    assert.deepEqual(importedVersion(`tesserae/${t}/versions/${v}/download-mosaic?downloadType=just_this_version`), { tesseraId: t, versionId: v });
    assert.deepEqual(importedVersion(`/mosaic-api/tesserae/${t.toUpperCase()}`), { tesseraId: t }, "no version: the latest");
    assert.equal(importedVersion("../lib/bench.tsr"), undefined, "a file name is matched by name instead");
    assert.equal(importedVersion(`https://example.com/not-tesserae/${t}`), undefined);
});

test("an import that names a version by the API's address is read at that version", async () => {
    const api = await withServer();
    try {
        const { tesseraId: house, all } = await tesseraWithHistory(api);

        /** A plaza importing the house through `uri`, published, and the scope it is read in. */
        const plazaImporting = async (uri: string) => {
            const plaza = randomUUID();
            const version = randomUUID();
            await api.send("POST", "/mosaic-api/tesserae", { id: plaza, name: `Plaza ${plaza.slice(0, 8)}` });

            const file = new MosaicFile();
            file.AddImport({ uri });
            file.AddSection({
                header: { id: plaza, version, message: "A plaza", author: "", timestamp: "", application: "test" },
                nodes: [{ id: randomUUID(), components: [{ type: "core::name", id: "Plaza" }] }],
            });
            const { blobId } = await uploaded(api, plaza, Buffer.from(await WriteMosaicFile(file)));
            const created = await api.send("POST", `/mosaic-api/tesserae/${plaza}/versions`, { blobId });
            assert.equal(created.body.state, CreateTesseraVersionResponseState.Ok, JSON.stringify(created.body));

            return await api.server.store.resolveScope([{ tesseraId: plaza, versionId: version }]);
        };
        const houseIn = (scope: Awaited<ReturnType<typeof plazaImporting>>) =>
            scope.entries.find(entry => entry.tesseraId === house);

        // Pinned to the first version: that one, though the house has moved on since.
        const pinned = await plazaImporting(`${api.server.url}/mosaic-api/tesserae/${house}/versions/${all[0]}`);
        assert.equal(houseIn(pinned)?.versionId, all[0]);
        assert.equal(houseIn(pinned)?.imported, true);
        assert.notEqual(pinned.entries.at(-1)?.tesseraId, house, "the import lies beneath what imports it");

        // Naming only the tessera: its latest.
        const latest = await plazaImporting(`tesserae/${house}`);
        assert.equal(houseIn(latest)?.versionId, all.at(-1));

        // Naming a version the house does not have: said, and left out.
        const missing = await plazaImporting(`/mosaic-api/tesserae/${house}/versions/${randomUUID()}`);
        assert.equal(houseIn(missing), undefined);
        assert.match(missing.warnings.join(" "), /a version the tessera "House" does not have/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a blob that is not an archive is a VALIDATION_ERROR, not a crash", async () => {
    const api = await withServer();
    try {
        const tesseraId = randomUUID();
        await api.send("POST", "/mosaic-api/tesserae", { id: tesseraId, name: "House" });

        const reserved = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/upload-mosaic-blob-url`);
        await api.put(`/mosaic-api/upload/${reserved.body.blobId}`, Buffer.from("not an archive"));

        const created = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/versions`, { blobId: reserved.body.blobId });

        assert.equal(created.body.state, CreateTesseraVersionResponseState.ValidationError);
        assert.match(created.body.validationErrors[0], /not a readable Mosaic archive/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a version naming a blob nobody uploaded is a VALIDATION_ERROR", async () => {
    const api = await withServer();
    try {
        const tesseraId = randomUUID();
        await api.send("POST", "/mosaic-api/tesserae", { id: tesseraId, name: "House" });

        const created = await api.send("POST", `/mosaic-api/tesserae/${tesseraId}/versions`, { blobId: randomUUID() });

        assert.equal(created.body.state, CreateTesseraVersionResponseState.ValidationError);
        assert.match(created.body.validationErrors[0], /has not been uploaded/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/**
 * A tessera with house-v1 published, then house-v2 on top of it: one version from the first,
 * two from the second, since every section is a version. `versions` is the newest after
 * each publish, `all` every version in order.
 */
async function tesseraWithHistory(api: Awaited<ReturnType<typeof withServer>>) {
    const tesseraId = randomUUID();
    await api.send("POST", "/mosaic-api/tesserae", { id: tesseraId, name: "House" });

    const versions: string[] = [];
    const all: string[] = [];

    for (const example of ["house-v1", "house-v2"]) {
        const published = await publish(api, tesseraId, example, all.at(-1));
        assert.equal(published.created.body.state, CreateTesseraVersionResponseState.Ok, JSON.stringify(published.created.body));
        versions.push(published.versions.at(-1)!);
        all.push(...published.versions);
    }

    return { tesseraId, versions, all };
}

test("downloading just this version rebuilds what was published, out of the database", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);

        const asked = await api.send("PUT",
            `/mosaic-api/tesserae/${tesseraId}/versions/${versions[0]}/download-mosaic?downloadType=${MosaicFileDownloadType.JustThisVersion}`);
        assert.equal(asked.status, 200);
        assert.match(asked.body.blobUrl, /\/mosaic-api\/download\//);

        // The answer is built from what the database holds, not handed back from the blob
        // the version arrived in, so it matches in content rather than byte for byte.
        const rebuilt = await LoadMosaicFile((await api.bytes(asked.body.blobUrl.replace(api.server.url, ""))).buffer);
        const published = await LoadMosaicFile(await archiveBytes("house-v1"));

        assert.deepEqual(
            rebuilt.index.sections.map(section => section.nodes.map(node => node.id)),
            published.index.sections.map(section => section.nodes.map(node => node.id)),
        );
        assert.deepEqual(
            [...rebuilt.serializedComponents].map(([type, rows]) => [type, rows.map(row => JSON.parse(row))]),
            [...published.serializedComponents].map(([type, rows]) => [type, rows.map(row => JSON.parse(row))]),
        );
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("emptying the blob table really does remove the bytes", async () => {
    const api = await withServer();
    try {
        const { tesseraId } = await tesseraWithHistory(api);
        void tesseraId;

        const before = await api.server.store.all(`SELECT count(*) AS n FROM api_blob WHERE bytes IS NOT NULL`);
        assert.ok(Number(before[0]!.n) > 0, "the uploads should be there to begin with");

        await api.server.store.forgetBlobs();

        const after = await api.server.store.all(`SELECT count(*) AS n FROM api_blob WHERE bytes IS NOT NULL`);
        assert.equal(Number(after[0]!.n), 0);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("a version is still readable once its blob is gone", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions, all } = await tesseraWithHistory(api);

        // Blobs carry bytes in and out; they are not storage. Once published, nothing the
        // server answers should depend on them still being there.
        await api.server.store.forgetBlobs();

        const asked = await api.send("PUT",
            `/mosaic-api/tesserae/${tesseraId}/versions/${versions[1]}/download-mosaic?downloadType=${MosaicFileDownloadType.WholeTesseraHistoryIntact}`);
        assert.equal(asked.status, 200);

        const file = await LoadMosaicFile((await api.bytes(asked.body.blobUrl.replace(api.server.url, ""))).buffer);
        assert.deepEqual(file.index.sections.map(s => s.header.version), all);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("nodes can be fetched once the blobs are gone", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);
        await api.server.store.forgetBlobs();

        const response = await fetch(
            `${api.server.url}/mosaic-api/tesserae/${tesseraId}/versions/${versions[0]}/nodes?format=tsr`,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ nodes: ["11111111-1111-4111-8111-111111111111"] }),
            });

        assert.equal(response.status, 200);
        const file = await LoadMosaicFile(new Uint8Array(await response.arrayBuffer()));
        assert.deepEqual(file.index.sections[0]!.nodes.map(node => node.id), ["11111111-1111-4111-8111-111111111111"]);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("downloading the whole history intact keeps every section", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions, all } = await tesseraWithHistory(api);

        const asked = await api.send("PUT",
            `/mosaic-api/tesserae/${tesseraId}/versions/${versions[1]}/download-mosaic?downloadType=${MosaicFileDownloadType.WholeTesseraHistoryIntact}`);
        const file = await LoadMosaicFile((await api.bytes(asked.body.blobUrl.replace(api.server.url, ""))).buffer);

        // house-v1 has one section and house-v2 has two, all kept, as versions of the tessera.
        assert.deepEqual(file.index.sections.map(s => s.header.version), all);
        assert.ok(file.index.sections.every(s => s.header.id === tesseraId));
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("downloading the whole history condensed drops what is no longer leading", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);

        const asked = await api.send("PUT",
            `/mosaic-api/tesserae/${tesseraId}/versions/${versions[1]}/download-mosaic?downloadType=${MosaicFileDownloadType.WholeTesseraHistoryCondensed}`);
        const file = await LoadMosaicFile((await api.bytes(asked.body.blobUrl.replace(api.server.url, ""))).buffer);

        const walls = file.serializedComponents.get("acme::geometry::wall") ?? [];
        assert.ok(walls.length < 6, `condensed should hold fewer than the 6 rows the two archives have, got ${walls.length}`);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("an unknown downloadType is a 400 that says what is allowed", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);

        const asked = await api.send("PUT",
            `/mosaic-api/tesserae/${tesseraId}/versions/${versions[0]}/download-mosaic?downloadType=sideways`);

        assert.equal(asked.status, 400);
        assert.match(asked.body.error, /Unknown downloadType "sideways"/);
        assert.match(asked.body.error, /just_this_version/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// The database underneath
// ---------------------------------------------------------------------------

test("a version's archive is queryable in the same database it is served from", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);

        // The API's bookkeeping is there...
        const tesserae = await api.server.store.all(`SELECT tessera_id, name FROM api_tessera`);
        assert.deepEqual(tesserae, [{ tessera_id: tesseraId, name: "House" }]);

        // ...and so is the content of every version, in the component tables.
        const walls = await api.server.store.all(
            `SELECT file_id, name FROM "acme::geometry::wall" ORDER BY file_id, idx`);
        assert.ok(walls.some(row => String(row.file_id) === `${tesseraId}/${versions[0]}`));
        assert.ok(walls.some(row => row.name === "North wall"));
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});

test("the SPARQL endpoint answers 501 until it is written, both ways a query can come", async () => {
    const api = await withServer();
    try {
        const { tesseraId, versions } = await tesseraWithHistory(api);
        const endpoint = `/mosaic-api/tesserae/${tesseraId}/versions/${versions[0]}/sparql`;

        const asked = await api.get(`${endpoint}?query=${encodeURIComponent("ASK { ?s ?p ?o }")}`);
        assert.equal(asked.status, 501);
        assert.match(asked.body.error, /not implemented/);

        const posted = await fetch(`${api.server.url}${endpoint}`, {
            method: "POST", headers: { "content-type": "application/sparql-query" }, body: "ASK { ?s ?p ?o }",
        });
        assert.equal(posted.status, 501);
        assert.match((await posted.json() as { error: string }).error, /not implemented/);
    } finally {
        await api.server.close();
        fs.rmSync(api.dir, { recursive: true, force: true });
    }
});
