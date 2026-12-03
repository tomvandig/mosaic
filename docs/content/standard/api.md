# API standard

The API standard describes an HTTP service for **keeping tesserae and their versions**: publishing
Mosaic files, reading them back and fetching parts of them. Like the file standard, it is written in
TypeSpec, in [`src/mosaic-api.tsp`](https://github.com/tomvandig/mosaic/blob/main/src/mosaic-api.tsp),
and emitted as OpenAPI 3 to
[`standard/mosaic-api.openapi3.json`](https://github.com/tomvandig/mosaic/blob/main/standard/mosaic-api.openapi3.json):

```bash
cd src
npm run compile-api-spec     # mosaic-api.tsp -> standard/mosaic-api.openapi3.json
```

The OpenAPI document is the contract. Any server that answers it is a Mosaic API, and any client
generated from it can talk to one. The reference server, `mosaic serve`, is described in
[The HTTP API](/sdk/http-api).

## Concepts

Tessera
: One model kept by the service, a tile of the mosaic. It has an id, a name and a history of
  versions.

Version
: One published state of a tessera. Each version names the version it follows
  (`previousVersionId`), so a tessera's history is a chain.

Blob
: Uploaded or downloadable bytes, addressed by id. Archives travel as blobs: they are uploaded to a
  blob first and then turned into a version, and downloads come back as a blob URL.

## Operations

Every route is under `/mosaic-api`.

| Method | Path | Operation | |
| --- | --- | --- | --- |
| `GET` | `/tesserae` | `tesserae` | List every tessera, with its latest version |
| `POST` | `/tesserae` | `createTessera` | Create a tessera (`CreateTesseraCommand`) |
| `GET` | `/tesserae/{tesseraId}` | `get_tessera` | A tessera with its full history |
| `DELETE` | `/tesserae/{tesseraId}` | `delete_tessera` | Remove a tessera |
| `POST` | `/tesserae/{tesseraId}/upload-mosaic-blob-url` | `uploadMosaicBlobUrl` | Reserve a blob to upload an archive into |
| `PUT` | `/upload/{blobId}` | `upload` | Upload the archive's bytes |
| `POST` | `/tesserae/{tesseraId}/versions` | `createTesseraVersion` | Add the versions an uploaded archive holds |
| `GET` | `/tesserae/{tesseraId}/versions/{versionId}` | `get_tessera_version` | One version and its provenance |
| `PUT` | `/tesserae/{tesseraId}/versions/{versionId}/download-mosaic` | `tessera_Mosaic` | Build a download, answered with a blob URL |
| `PUT` | `/download/{blobId}` | `download` | Fetch a blob's bytes |
| `POST` | `/tesserae/{tesseraId}/versions/{versionId}/nodes` | `fetchNodes` | A subset of nodes, as `.glb` or `.tsr` |
| `GET` | `/tesserae/{tesseraId}/versions/{versionId}/sparql` | `sparqlQuery` | A SPARQL query, in the URL |
| `POST` | `/tesserae/{tesseraId}/versions/{versionId}/sparql` | `sparqlQueryPost` | A SPARQL query, as the body |
| `GET` | `/tesserae/{tesseraId}/versions/{versionId}/node/{+path}` | `nodeAtPath` | The node a path names, in the format its extension names |
| `GET` | `/tesserae/{tesseraId}/versions/{versionId}/types` | `get_types` | The component types in a version |

## Publishing a version

Publishing takes three calls. The bytes go to a blob, and the versions are then created *from* the
blob. That keeps the upload a plain `PUT` of a file, separate from the JSON request that names it.

The archive says what the versions are. Every section of a Mosaic file is a version of one tessera:
its header's `id` is the tessera, `version` the version, and `previousVersion` the version it was made
on. So the API's ids are the file's: a `TesseraVersion`'s `versionId` and `previousVersionId` are a
section's `version` and `previousVersion`, and its provenance is the rest of that header. Each section
the tessera does not have yet becomes a version; an archive may hold the history before them too, or
only what is new.

::: code-group

```http [1. reserve a blob]
POST /mosaic-api/tesserae/{tesseraId}/upload-mosaic-blob-url

→ 200  { "blobId": "…", "putURL": "…" }
```

```http [2. upload]
PUT /mosaic-api/upload/{blobId}
Content-Type: application/octet-stream

<the .tsr bytes>

→ 200
```

```http [3. create the version]
POST /mosaic-api/tesserae/{tesseraId}/versions
Content-Type: application/json

{ "blobId": "…" }

→ 200  { "state": "OK", "validationErrors": [] }
```

:::

`createTesseraVersion` answers with a **state**, not an HTTP error:

| `state` | Meaning |
| --- | --- |
| `OK` | The new versions were added -- or there were none, since publishing the same versions again changes nothing |
| `OUT_OF_DATE` | The first new version was made on an earlier version than the one the tessera is on. Someone else published first |
| `VALIDATION_ERROR` | The blob is not a readable Mosaic file, a section belongs to another tessera, the new versions are not one line, or one was made on a version the tessera does not have. `validationErrors` says which |

This is optimistic concurrency, and the file carries it. Every version says which version it was made
on, and one made on anything but the newest is refused rather than silently layered over someone
else's work. A client that is out of date makes its versions again on top of the newest one -- new
version ids, as a rebased commit gets a new hash -- and publishes those. A tessera's history is one
line; a file can fork, the server cannot.

## Downloading

`download-mosaic` takes a `downloadType` query parameter, which says how much history to include:

| `downloadType` | Answers with |
| --- | --- |
| `just_this_version` | This version alone: its one section, naming the version it was made on |
| `whole_tessera_history_intact` | Every version up to this one, each its own section, in the order of the chain |
| `whole_tessera_history_condensed` | The same history, collapsed to what is still in effect |
| `whole_tessera_and_imports_history_condensed` | As above, with the tessera's imports included |

The answer is a `TesseraVersionMosaicFile`: `{ "blobUrl": "…" }`, to be fetched with `download`.

## Fetching nodes

`fetchNodes` takes part of a version rather than the whole of it. `format` is `glb` (for a
viewer) or `tsr` (a Mosaic archive in its own right), and the body is a `NodeFetchRequest`:

```json
{
  "nodes": ["55555555-…", "66666666-…"],
  "componentTypes": ["core::transform"],
  "includeChildren": true,
  "compose": true
}
```

| Field | |
| --- | --- |
| `nodes` | The node ids to fetch |
| `componentTypes` | Only these component types. All of them when left out |
| `includeChildren` | Take everything beneath them as well, following `core::child` |
| `compose` | Resolve `core::inherit` first, as composing does |

## Querying with SPARQL

Each version is a SPARQL query service, as the
[SPARQL 1.1 Protocol](https://www.w3.org/TR/sparql11-protocol/#query-operation) describes one: a
single URL, `…/versions/{versionId}/sparql`, that takes a query either of the two ways the protocol
allows and answers in the format the client asks for. Any SPARQL client can be pointed at it.

::: code-group

```http [GET]
GET /mosaic-api/tesserae/{tesseraId}/versions/{versionId}/sparql?query=ASK%20%7B%20%3Fs%20%3Fp%20%3Fo%20%7D
Accept: application/sparql-results+json
```

```http [POST]
POST /mosaic-api/tesserae/{tesseraId}/versions/{versionId}/sparql
Content-Type: application/sparql-query
Accept: application/sparql-results+json

ASK { ?s ?p ?o }
```

:::

GET suits short queries and caching. POST is there for queries too long for a URL. Both take:

| Parameter | In | |
| --- | --- | --- |
| `query` | query string (GET) or body (POST) | The SPARQL query |
| `default-graph-uri` | query string, repeatable | The graphs that make up the default graph. Overrides `FROM` |
| `named-graph-uri` | query string, repeatable | The named graphs the query can see. Overrides `FROM NAMED` |
| `Accept` | header | Which result format to answer with |

What comes back depends on the query, and on `Accept`:

| Query | Media types |
| --- | --- |
| `SELECT`, `ASK` | `application/sparql-results+json`, `application/sparql-results+xml`, `text/csv`, `text/tab-separated-values` |
| `CONSTRUCT`, `DESCRIBE` | `text/turtle`, `application/n-triples`, `application/ld+json`, `application/rdf+xml` |

A query that does not parse answers `400` with a `SparqlQueryError`, `{ "error": "…" }`.

The protocol's third form, a `POST` of `application/x-www-form-urlencoded` with `query=` in the body,
is not in the spec, and nor is the update operation: the endpoint reads a version, and versions are
not changed in place.

::: warning
The SPARQL endpoint is specified but not implemented by the reference server, which answers
`501 Not Implemented`. How nodes and components become RDF — which IRIs nodes and component types
get — is not decided yet, and is what an implementation needs first.
:::

## Nodes by path

`fetchNodes` names its nodes in a JSON body. `node` names one in the URL instead, so a client that
builds URLs from a template can reach it with a plain `GET`. A 3D Tiles content template such as
`content/{level}_{longitude}_{latitude}.glb` is one:

```http
GET /mosaic-api/tesserae/{tesseraId}/versions/{versionId}/node/content/3_5_2.glb

→ 200  Content-Type: model/gltf-binary
```

The path is one or more segments separated by `/`, each naming a node beneath the one before it,
from a root of the version, and it ends in the format to answer in: `root/parent/child.glb`. A
segment matches a node by its id or by its name. The extension is not part of the last name, and it
is required. The answer is that node and everything beneath it:

| Extension (`NodePathFormat`) | Answers with |
| --- | --- |
| `.gltf` | `model/gltf+json` |
| `.glb` | `model/gltf-binary` |

More formats can be added to `NodePathFormat` without a new route. A path with no extension, or with
one the server does not answer in, is a `400` with a `NodePathFormatUnknown`, which lists what is
`supported`. A path no node answers to is a `404` with a `NodePathNotFound`. Only the last segment
has an extension: a dot anywhere earlier is part of a name.

The parameter is `{+path}`, an [RFC 6570](https://www.rfc-editor.org/rfc/rfc6570#section-3.2.3)
reserved expansion, which may hold `/`. OpenAPI 3 cannot express that of a path parameter, so
`mosaic-api.openapi3.json` shows `{path}` and marks the parameter with
`"x-mosaic-reserved-expansion": true`. A client should encode each segment and keep the slashes
between them; a server should match the rest of the URL.

::: warning
The node route is specified but not implemented by the reference server. It checks the extension,
answering `400` as above, and otherwise answers `501 Not Implemented`.
:::

## Models

| Model | Fields |
| --- | --- |
| `TesseraStatus` | `id`, `name`, `latestVersion` |
| `TesseraDetails` | `id`, `name`, `history: TesseraVersion[]` |
| `TesseraVersion` | `tesseraId`, `versionId`, `previousVersionId?`, `provenance` -- one section of the tessera's archive |
| `MosaicProvenanceData` | `author`, `timestamp`, `application`, `message` |
| `CreateTesseraCommand` | `id`, `name` |
| `UpdateTesseraCommand` | `name` |
| `CreateTesseraVersionCommand` | `blobId` -- the versions are read from the archive |
| `CreateTesseraVersionResponse` | `state`, `validationErrors` |
| `BlobResponse` | `blobId`, `putURL` |
| `TesseraVersionMosaicFile` | `blobUrl` |
| `NodeFetchRequest` | `nodes`, `componentTypes?`, `includeChildren?`, `compose?` |
| `SparqlQueryError` | `error` |
| `NodePathFormatUnknown` | `error`, `supported: NodePathFormat[]` |
| `NodePathNotFound` | `error` |

All ids are UUIDs.

## Clients

Because the API is an OpenAPI document, a client can be generated for any language with standard
OpenAPI tooling. The repository generates a TypeScript one into `sdk/ts/src/api/`:

```bash
cd src
npm run gen-api-sdk          # mosaic-api.openapi3.json -> sdk/ts/src/api/
```
