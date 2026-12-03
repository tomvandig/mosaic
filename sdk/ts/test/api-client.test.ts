import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { serve, type RunningServer } from "../src/api/Server.ts";
import { MosaicApiClient, ApiError } from "../src/api/MosaicApiClient.ts";
import { API_ROUTES } from "../src/api/MosaicApiRoutes.ts";
import { CreateTesseraVersionResponseState, MosaicFileDownloadType, NodeFetchFormat } from "../src/api/MosaicApiTypes.ts";
import { LoadMosaicFile, WriteMosaicFile } from "../src/MosaicFile.ts";
import { rebaseOnto } from "../src/Versions.ts";
import { parseGlb } from "../src/gltf/GltfDocument.ts";
import { CORE_TYPE } from "../src/core/schemas.ts";
import { GLTF_TYPE } from "../src/gltf/schemas.ts";
import { packMosaicSource } from "../src/MosaicPack.ts";
import { readExample, resolveExampleSchema } from "./fixtures.ts";

/**
 * These talk to a server that is really listening: a real port, real sockets, real HTTP.
 * Starting and stopping it is part of what each test checks, so a server that fails to
 * come up, or fails to let go of its port, fails the test rather than hiding.
 */

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "mosaic-client-"));
}

/** True when something is accepting connections on that port. */
function isListening(port: number, host = "127.0.0.1"): Promise<boolean> {
    return new Promise(resolve => {
        const socket = net.connect({ port, host });
        const settle = (answer: boolean) => {
            socket.destroy();
            resolve(answer);
        };
        socket.once("connect", () => settle(true));
        socket.once("error", () => settle(false));
        socket.setTimeout(2000, () => settle(false));
    });
}

/** Starts a server on a port the OS picks, and hands back a client pointed at it. */
async function started(): Promise<{ server: RunningServer; client: MosaicApiClient; dir: string }> {
    const dir = tempDir();
    const server = await serve({ database: path.join(dir, "api.duckdb") });
    return { server, client: new MosaicApiClient(server.url), dir };
}

async function stopped(started: { server: RunningServer; dir: string }): Promise<void> {
    await started.server.close();
    fs.rmSync(started.dir, { recursive: true, force: true });
}

async function archiveBytes(name: string): Promise<Uint8Array> {
    return await packMosaicSource(readExample(name), resolveExampleSchema);
}

/**
 * An example archive made into versions of a tessera, as a client does before publishing:
 * every section a new version of it, one after another, the first made on `onto`.
 */
async function versionsOf(example: string, tesseraId: string, onto?: string): Promise<{ bytes: Uint8Array; versions: string[] }> {
    const file = await LoadMosaicFile(await archiveBytes(example));
    rebaseOnto(file.index.sections, tesseraId, onto);
    return { bytes: await WriteMosaicFile(file), versions: file.index.sections.map(section => section.header.version) };
}

// ---------------------------------------------------------------------------
// The server's lifecycle
// ---------------------------------------------------------------------------

test("the server takes a real port, answers on it, and gives it up when closed", async () => {
    const running = await started();
    const { port } = running.server;

    assert.ok(port > 0, "the OS should have handed out a real port");
    assert.equal(await isListening(port), true, "it should be accepting connections");

    // A real round trip over that socket, through the generated client.
    assert.deepEqual(await running.client.tesserae(), []);

    await stopped(running);

    assert.equal(await isListening(port), false, "the port should be free again");
    await assert.rejects(() => running.client.tesserae(), (error: Error) => {
        // Whatever fetch calls it, this is a connection failure and not an ApiError:
        // there is no longer a server to answer.
        assert.ok(!(error instanceof ApiError), `expected a connection failure, got ${error.message}`);
        return true;
    });
});

test("a second server starts on the port the first one released", async () => {
    const first = await started();
    const { port } = first.server;
    await stopped(first);

    const dir = tempDir();
    const second = await serve({ database: path.join(dir, "api.duckdb"), port });
    try {
        assert.equal(second.port, port, "it should have taken the same port");
        assert.deepEqual(await new MosaicApiClient(second.url).tesserae(), []);
    } finally {
        await second.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("two servers run side by side without treading on each other", async () => {
    const one = await started();
    const two = await started();

    try {
        assert.notEqual(one.server.port, two.server.port);

        await one.client.createTessera({ body: { id: randomUUID(), name: "On the first" } });

        assert.equal((await one.client.tesserae()).length, 1);
        assert.equal((await two.client.tesserae()).length, 0, "the second has its own database");
    } finally {
        await stopped(one);
        await stopped(two);
    }
});

// ---------------------------------------------------------------------------
// The client against that server
// ---------------------------------------------------------------------------

test("the client has a method for every operation in the spec", () => {
    const client = new MosaicApiClient("http://example.invalid");
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(client))
        .filter(name => name !== "constructor");

    assert.equal(methods.length, API_ROUTES.length);
    for (const name of ["tesserae", "createTessera", "getTessera", "deleteTessera", "uploadMosaicBlobUrl",
        "createTesseraVersion", "getTesseraVersion", "tesseraMosaic", "upload", "download", "fetchNodes",
        "sparqlQuery", "sparqlQueryPost", "getTypes", "nodeAtPath"]) {
        assert.ok(methods.includes(name), `no client method ${name}`);
    }
});

test("a tessera goes through its whole life over HTTP", async () => {
    const running = await started();
    const { client } = running;

    try {
        const tesseraId = randomUUID();
        await client.createTessera({ body: { id: tesseraId, name: "Terrace" } });

        assert.deepEqual(await client.tesserae(), [{ id: tesseraId, name: "Terrace", latestVersion: "" }]);
        assert.deepEqual(await client.getTessera({ tesseraId }), { id: tesseraId, name: "Terrace", history: [] });

        // A blob url, an upload, and a version built on it.
        const blob = await client.uploadMosaicBlobUrl({ tesseraId });
        assert.equal(blob.putURL, `${running.server.url}/mosaic-api/upload/${blob.blobId}`);

        const { bytes, versions } = await versionsOf("house-v1", tesseraId);
        await client.upload({ blobId: blob.blobId, body: bytes });

        const versionId = versions.at(-1)!;
        const created = await client.createTesseraVersion({ tesseraId, body: { blobId: blob.blobId } });
        assert.equal(created.state, CreateTesseraVersionResponseState.Ok);

        const version = await client.getTesseraVersion({ tesseraId, versionId });
        assert.equal(version.tesseraId, tesseraId);
        assert.equal(version.provenance.message, "Initial two walls");

        assert.equal((await client.tesserae())[0]!.latestVersion, versionId);
        assert.equal((await client.getTessera({ tesseraId })).history.length, 1);

        // ...and back down again.
        await client.deleteTessera({ tesseraId });
        assert.deepEqual(await client.tesserae(), []);
    } finally {
        await stopped(running);
    }
});

test("bytes survive the round trip through the client", async () => {
    const running = await started();
    const { client } = running;

    try {
        const tesseraId = randomUUID();
        await client.createTessera({ body: { id: tesseraId, name: "Terrace" } });

        const blob = await client.uploadMosaicBlobUrl({ tesseraId });
        const uploaded = await archiveBytes("gltf-box");
        await client.upload({ blobId: blob.blobId, body: uploaded });

        const downloaded = await client.download({ blobId: blob.blobId });

        assert.ok(downloaded instanceof Uint8Array);
        assert.deepEqual([...downloaded], [...uploaded], "what came back is what went up");

        // And it is still an archive after all that.
        const file = await LoadMosaicFile(downloaded);
        assert.equal(file.index.sections[0]!.header.id, readExample("gltf-box").index.sections[0]!.header.id);
    } finally {
        await stopped(running);
    }
});

test("a download url the server hands out can be fetched with the same client", async () => {
    const running = await started();
    const { client } = running;

    try {
        const tesseraId = randomUUID();
        await client.createTessera({ body: { id: tesseraId, name: "Terrace" } });

        const versions: string[] = [];
        const all: string[] = [];

        for (const example of ["house-v1", "house-v2"]) {
            const blob = await client.uploadMosaicBlobUrl({ tesseraId });
            const made = await versionsOf(example, tesseraId, all.at(-1));
            await client.upload({ blobId: blob.blobId, body: made.bytes });

            const created = await client.createTesseraVersion({ tesseraId, body: { blobId: blob.blobId } });
            assert.equal(created.state, CreateTesseraVersionResponseState.Ok, JSON.stringify(created));

            versions.push(made.versions.at(-1)!);
            all.push(...made.versions);
        }

        const asked = await client.tesseraMosaic({
            tesseraId,
            versionId: versions[1]!,
            downloadType: MosaicFileDownloadType.WholeTesseraHistoryIntact,
        });

        // The url points back at this server, and the blob behind it is the whole history.
        assert.ok(asked.blobUrl.startsWith(running.server.url), asked.blobUrl);
        const blobId = asked.blobUrl.split("/").pop()!;
        const file = await LoadMosaicFile(await client.download({ blobId }));

        assert.deepEqual(file.index.sections.map(s => s.header.version), all);
    } finally {
        await stopped(running);
    }
});

// ---------------------------------------------------------------------------
// What the client does with the answers it does not like
// ---------------------------------------------------------------------------

test("a 404 from the server becomes an ApiError with the reason", async () => {
    const running = await started();

    try {
        await assert.rejects(
            () => running.client.getTessera({ tesseraId: randomUUID() }),
            (error: unknown) => {
                assert.ok(error instanceof ApiError);
                assert.equal(error.status, 404);
                assert.match(error.message, /No tessera/);
                return true;
            },
        );
    } finally {
        await stopped(running);
    }
});

test("a 400 carries the message the server wrote", async () => {
    const running = await started();

    try {
        const id = randomUUID();
        await running.client.createTessera({ body: { id, name: "One" } });

        await assert.rejects(
            () => running.client.createTessera({ body: { id, name: "Two" } }),
            (error: unknown) => {
                assert.ok(error instanceof ApiError);
                assert.equal(error.status, 400);
                assert.match(error.message, /already exists/);
                return true;
            },
        );
    } finally {
        await stopped(running);
    }
});

test("a state the API answers with is not an error", async () => {
    const running = await started();
    const { client } = running;

    try {
        const tesseraId = randomUUID();
        await client.createTessera({ body: { id: tesseraId, name: "Terrace" } });

        // Being refused is an ordinary answer, so it comes back as a value.
        const answer = await client.createTesseraVersion({ tesseraId, body: { blobId: randomUUID() } });

        assert.equal(answer.state, CreateTesseraVersionResponseState.ValidationError);
        assert.ok(answer.validationErrors.length > 0);
    } finally {
        await stopped(running);
    }
});

test("the SPARQL operations reach the server and report that they are not written yet", async () => {
    const running = await started();
    const ids = { tesseraId: randomUUID(), versionId: randomUUID() };
    const notWritten = (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 501);
        return true;
    };

    try {
        await assert.rejects(() => running.client.sparqlQuery({ ...ids, query: "ASK { ?s ?p ?o }" }), notWritten);
        await assert.rejects(() => running.client.sparqlQueryPost({ ...ids, body: "ASK { ?s ?p ?o }" }), notWritten);
    } finally {
        await stopped(running);
    }
});

test("the SPARQL client sends a query the way the protocol says to", async () => {
    const sent: Array<{ url: URL; init: RequestInit }> = [];
    const fetch = (async (url: string, init: RequestInit) => {
        sent.push({ url: new URL(url), init });
        return new Response("{\"head\":{},\"boolean\":true}", {
            status: 200, headers: { "content-type": "application/sparql-results+json" },
        });
    }) as typeof globalThis.fetch;
    const client = new MosaicApiClient("http://example.invalid", { fetch });
    const ids = { tesseraId: "t", versionId: "v" };
    const graphs = { defaultGraphUri: ["urn:a", "urn:b"], namedGraphUri: ["urn:c"] };

    const answer = await client.sparqlQuery({ ...ids, ...graphs, query: "ASK { ?s ?p ?o }", accept: "application/sparql-results+json" });
    await client.sparqlQueryPost({ ...ids, ...graphs, body: "SELECT * { ?s ?p ?o }" });

    const [get, post] = sent;
    assert.equal(get!.url.pathname, "/mosaic-api/tesserae/t/versions/v/sparql");
    assert.equal(get!.url.searchParams.get("query"), "ASK { ?s ?p ?o }");
    // Repeated, not comma-joined: a graph IRI may itself hold a comma.
    assert.deepEqual(get!.url.searchParams.getAll("default-graph-uri"), ["urn:a", "urn:b"]);
    assert.deepEqual(get!.url.searchParams.getAll("named-graph-uri"), ["urn:c"]);
    assert.deepEqual(get!.init.headers, { accept: "application/sparql-results+json" });

    assert.equal(post!.init.method, "POST");
    assert.equal(post!.init.body, "SELECT * { ?s ?p ?o }");
    assert.deepEqual(post!.init.headers, { "content-type": "application/sparql-query" });
    assert.equal(post!.url.searchParams.has("query"), false);
    assert.deepEqual(post!.url.searchParams.getAll("default-graph-uri"), ["urn:a", "urn:b"]);

    // Which format came back is part of the answer.
    assert.equal(answer.contentType, "application/sparql-results+json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(answer.bytes)), { head: {}, boolean: true });
});

test("the node client keeps the slashes of a path and encodes what is between them", async () => {
    const asked: URL[] = [];
    const fetch = (async (url: string) => {
        asked.push(new URL(url));
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "model/gltf-binary" } });
    }) as typeof globalThis.fetch;
    const client = new MosaicApiClient("http://example.invalid", { fetch });

    const glb = await client.nodeAtPath({ tesseraId: "t", versionId: "v", path: "content/3_5_2.glb" });
    await client.nodeAtPath({ tesseraId: "t", versionId: "v", path: "North wing/Wall #1.gltf" });

    // The format is in the answer as well as the URL, since the extension chose it.
    assert.equal(glb.contentType, "model/gltf-binary");
    assert.deepEqual([...glb.bytes], [1, 2, 3]);
    assert.equal(asked[0]!.pathname, "/mosaic-api/tesserae/t/versions/v/node/content/3_5_2.glb");
    assert.equal(asked[1]!.pathname, "/mosaic-api/tesserae/t/versions/v/node/North%20wing/Wall%20%231.gltf");
});

test("a client pointed at nothing fails to connect rather than hanging", async () => {
    // Port 1 is not something a server here listens on.
    const client = new MosaicApiClient("http://127.0.0.1:1");

    await assert.rejects(() => client.tesserae(), (error: unknown) => {
        assert.ok(!(error instanceof ApiError), "there is no HTTP answer to make an ApiError from");
        return true;
    });
});

// ---------------------------------------------------------------------------
// Fetching a set of nodes, built on demand
// ---------------------------------------------------------------------------

const WALL_FRONT = "55555555-5555-4555-8555-555555555555";
const WALL_SIDE = "66666666-6666-4666-8666-666666666666";

/** Publishes an example as the first version of a tessera, and hands back its ids. */
async function publish(client: MosaicApiClient, example: string) {
    const tesseraId = randomUUID();
    await client.createTessera({ body: { id: tesseraId, name: example } });

    const blob = await client.uploadMosaicBlobUrl({ tesseraId });
    const { bytes, versions } = await versionsOf(example, tesseraId);
    await client.upload({ blobId: blob.blobId, body: bytes });

    const versionId = versions.at(-1)!;
    const created = await client.createTesseraVersion({ tesseraId, body: { blobId: blob.blobId } });
    assert.equal(created.state, CreateTesseraVersionResponseState.Ok, JSON.stringify(created));

    return { tesseraId, versionId };
}

test("fetching nodes as a glb gives something a viewer can open", async () => {
    const running = await started();
    const { client } = running;

    try {
        const { tesseraId, versionId } = await publish(client, "gltf-box");

        const bytes = await client.fetchNodes({
            tesseraId, versionId,
            format: NodeFetchFormat.Glb,
            body: { nodes: [WALL_FRONT] },
        });

        // A real GLB: the magic, and one wall with the geometry it needs.
        assert.deepEqual([...bytes.subarray(0, 4)], [0x67, 0x6c, 0x54, 0x46]);
        const { document, binaryChunk } = parseGlb(bytes);
        assert.equal(document.nodes!.filter(node => node.mesh !== undefined).length, 1);
        assert.equal(document.meshes?.length, 1);
        assert.equal(binaryChunk?.byteLength, 168, "the geometry the mesh names came along");
    } finally {
        await stopped(running);
    }
});

test("fetching the same nodes as a tsr gives an archive that can be published again", async () => {
    const running = await started();
    const { client } = running;

    try {
        const { tesseraId, versionId } = await publish(client, "gltf-box");

        const bytes = await client.fetchNodes({
            tesseraId, versionId,
            format: NodeFetchFormat.Tsr,
            body: { nodes: [WALL_FRONT, WALL_SIDE] },
        });

        const file = await LoadMosaicFile(bytes);
        const nodes = file.index.sections[0]!.nodes.map(node => node.id);
        assert.ok(nodes.includes(WALL_FRONT));
        assert.ok(nodes.includes(WALL_SIDE));

        // Every reference in it resolves inside it: it is a file, not a fragment.
        for (const node of file.index.sections[0]!.nodes) {
            for (const reference of node.components ?? []) {
                if ((reference.index ?? -1) < 0) continue;
                assert.doesNotThrow(() => file.readRawComponent(reference.type, reference.index!));
            }
        }
    } finally {
        await stopped(running);
    }
});

test("asking for a subset of component types narrows what comes back", async () => {
    const running = await started();
    const { client } = running;

    try {
        const { tesseraId, versionId } = await publish(client, "gltf-box");

        const bytes = await client.fetchNodes({
            tesseraId, versionId,
            format: NodeFetchFormat.Tsr,
            body: { nodes: [WALL_FRONT], componentTypes: [CORE_TYPE.transform] },
        });

        const file = await LoadMosaicFile(bytes);
        const wall = file.index.sections[0]!.nodes.find(node => node.id === WALL_FRONT)!;

        assert.deepEqual(wall.components!.map(c => c.type), [CORE_TYPE.transform]);
        assert.equal(file.serializedComponents.has(GLTF_TYPE.meshPrimitive), false, "no mesh was asked for");
    } finally {
        await stopped(running);
    }
});

test("asking for children brings the whole subtree", async () => {
    const running = await started();
    const { client } = running;

    try {
        const { tesseraId, versionId } = await publish(client, "instanced-boxes");
        const row = "50505050-5050-4050-8050-505050505050";

        const alone = await client.fetchNodes({
            tesseraId, versionId, format: NodeFetchFormat.Tsr, body: { nodes: [row] },
        });
        const withChildren = await client.fetchNodes({
            tesseraId, versionId, format: NodeFetchFormat.Tsr, body: { nodes: [row], includeChildren: true },
        });

        const without = (await LoadMosaicFile(alone)).index.sections[0]!.nodes.length;
        const deep = (await LoadMosaicFile(withChildren)).index.sections[0]!.nodes.length;
        assert.ok(deep > without, `expected more nodes with children: ${deep} vs ${without}`);

        // And as a glb, the boxes beneath it are really placed.
        const glb = await client.fetchNodes({
            tesseraId, versionId, format: NodeFetchFormat.Glb, body: { nodes: [row], includeChildren: true },
        });
        const { document } = parseGlb(glb);
        assert.equal(document.nodes!.filter(node => node.mesh !== undefined).length, 2, "two boxes under that row");
    } finally {
        await stopped(running);
    }
});

test("the server says how many nodes it built, and which were not there", async () => {
    const running = await started();
    const { client } = running;

    try {
        const { tesseraId, versionId } = await publish(client, "gltf-box");
        const missing = "00000000-0000-4000-8000-000000000000";

        // The headers carry it, so the answer itself stays a plain stream of bytes.
        const response = await fetch(
            `${running.server.url}/mosaic-api/tesserae/${tesseraId}/versions/${versionId}/nodes?format=glb`,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ nodes: [WALL_FRONT, missing] }),
            });

        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "model/gltf-binary");
        assert.equal(response.headers.get("x-mosaic-missing"), missing);
        assert.ok(Number(response.headers.get("x-mosaic-nodes")) > 0);
    } finally {
        await stopped(running);
    }
});

test("an empty request and an unknown format are refused with a reason", async () => {
    const running = await started();
    const { client } = running;

    try {
        const { tesseraId, versionId } = await publish(client, "gltf-box");

        await assert.rejects(
            () => client.fetchNodes({ tesseraId, versionId, format: NodeFetchFormat.Glb, body: { nodes: [] } }),
            (error: unknown) => {
                assert.ok(error instanceof ApiError);
                assert.equal(error.status, 400);
                assert.match(error.message, /at least one id/);
                return true;
            },
        );

        const response = await fetch(
            `${running.server.url}/mosaic-api/tesserae/${tesseraId}/versions/${versionId}/nodes?format=obj`,
            { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nodes: [WALL_FRONT] }) });

        assert.equal(response.status, 400);
        assert.match((await response.json() as { error: string }).error, /Unknown format "obj"/);
    } finally {
        await stopped(running);
    }
});

test("a version that is not there is a 404 rather than an empty file", async () => {
    const running = await started();

    try {
        await assert.rejects(
            () => running.client.fetchNodes({
                tesseraId: randomUUID(), versionId: randomUUID(),
                format: NodeFetchFormat.Glb, body: { nodes: [WALL_FRONT] },
            }),
            (error: unknown) => {
                assert.ok(error instanceof ApiError);
                assert.equal(error.status, 404);
                return true;
            },
        );
    } finally {
        await stopped(running);
    }
});
