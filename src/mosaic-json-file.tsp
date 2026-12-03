
import "@typespec/json-schema";

using JsonSchema;

@format("uuid")
@pattern("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
scalar uuid extends string;

@pattern("</[A-Za-z0-9.]+")
scalar component_file_name extends string;

enum OperationType
{
    PASS_THROUGH, // I neither want to set nor unset this value
    DELETE, // I want to unset this value
    VALUE // I want to set this value
}

model ComponentReference
{
    type: string;               // the component type, e.g. "khronos::gltf::meshPrimitive"
    id: string;                 // names this reference within the node
    index?: int32 = -1;         // the row in the type's table; -1, the default, means the
                                // reference carries no value and the type has no table
    operation?: OperationType = OperationType.VALUE;
}

model MosaicNode {
    id: uuid;
    components?: ComponentReference[];
}

// Every section is a version of one tessera, and the versions of a tessera form a chain:
// each names the version it was made on. The chain is what orders a tessera's sections --
// where two set the same thing, the one further along the chain wins -- and the order they
// are written in the file is not. Two versions made on the same one are concurrent -- two
// first versions, both made on nothing, included; the one further from the start of the
// chain comes later, and between equals the greater version id.
//
// A file holds one chain per tessera. It may fork, and it may start on a version the file
// does not hold, but all of it has to meet: versions of one tessera that start from
// different places are different branches, and a file holding them is refused.
//
// Tesserae have no order between them, and one tessera's history says nothing about
// another's: two authors changing their tesserae on the same day need not have seen each
// other's changes, then or ever. Combining tesserae -- by import or by federation -- takes
// one version of each, the latest unless another is asked for, and lays them over one
// another: an import lies beneath what imports it, and federation lays them in the order
// asked for.
model MosaicProvenanceHeader
{
    id: uuid;                   // the tessera this section is a version of
    version: uuid;              // this version; never reused for different content
    previousVersion?: uuid;     // the version of the same tessera this one was made on;
                                // left out for a tessera's first version
    message: string;            // user specified description of the change
    author: string;             // who made this version, e.g. "John.Doe@mail.com"
    timestamp: string;          // ISO 8601 datetime e.g. "2025-06-25"
    application: string;
}

model MosaicFileHeader {
    mosaicVersion: string;
}

model ImportNode
{
    uri: string;                // the tessera imported; the uri may name one version of it,
                                // and without one the import is its latest version
    integrity?: string;
}

enum ComponentFileType
{
    NDJSON,
    PARQUET
}

model ComponentTableReference
{
    filename: component_file_name;
    type: ComponentFileType;
    schema: unknown;
}

model MosaicDataSection
{
    header: MosaicProvenanceHeader;
    nodes: MosaicNode[];
}

// The $id is the file name the schema is published under, so a $ref to it from anywhere
// else resolves to the file that is actually there.
@jsonSchema
@id("mosaic-index-file.schema.json")
model MosaicIndexFile {
    header: MosaicFileHeader;
    "imports": ImportNode[];
    componentTables: ComponentTableReference[];
    sections: MosaicDataSection[];
}

// Seal every object schema. Without this, JSON Schema treats unlisted properties
// as allowed, and code generators emit a catch-all index signature on every type.
// (`seal-object-schemas` in tspconfig emits `unevaluatedProperties`, which
// quicktype does not understand -- `additionalProperties` is the portable form.)
@@extension(ComponentReference, "additionalProperties", Json<false>);
@@extension(MosaicNode, "additionalProperties", Json<false>);
@@extension(MosaicProvenanceHeader, "additionalProperties", Json<false>);
@@extension(MosaicFileHeader, "additionalProperties", Json<false>);
@@extension(ImportNode, "additionalProperties", Json<false>);
@@extension(ComponentTableReference, "additionalProperties", Json<false>);
@@extension(MosaicDataSection, "additionalProperties", Json<false>);
@@extension(MosaicIndexFile, "additionalProperties", Json<false>);
