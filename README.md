![Mosaic](mosaic.png)

# mosaic

[docs & examples](https://tomvandig.github.io/mosaic/dist/docs) 

Mosaic is a file format for **incremental collaboration on geometric, structured data**. Many data sources may be combined to form a bigger composed picture but in the composition they **retain their identity and lineage**.

Collaboration is **distributed**: out-of-sync authors, tools and systems work on their own copies, even offline, and stable ids and versioned layers let their work combine, via the API or as files. Adoption is **incremental**: any format can be brought in, so a Dropbox folder of snapshots can collaborate with API users POSTing diffs.

Mosaic takes lessons from and addresses shortcomings of modern data patterns from ***usd*, *ecs*, *json* and *gltf***, and combines them into a single flexible data system.

Mosaic:
* is **unopinionated** on your data
* can **serialize & validate** any data type with JSON schema component schemas
* lets many authors, tools and out-of-sync systems **collaborate on the same data** using a powerful composition system, through file exchange or through an API
* identifies data by stable UUIDs and **records every change** as a versioned layer, so work done apart can be combined
* takes an ECS approach to **decoupling data from usecases**
* elevates parent-child relationships to allow for native **geometric assemby reuse** and **semantic typing**

Please see below for documentation.

## Status

Mosaic is currently in active development, not yet ready for production use.

## Mosaic is not for you if

* **You need production-ready tooling today.** The standard is pre-1.0 and will still change in breaking ways. The IFC, glTF and SVG converters illustrate what the format can do; they are not production-grade translators.
* **Versioning whole files in git is enough.** If you need a history of each file and a way to share it, git (with Git LFS for large files) already does that. Mosaic is for when you need to know which object changed, layer one party's changes over another's, or combine models from different sources while keeping track of where each part came from.
* **One tool owns the whole model.** If a single author exports a finished model for others to look at, a plain glTF or IFC file is simpler, and Mosaic's layering and provenance buy you little.
* **You need maximum data compression or resource efficiency.** Other formats are better suited for that, such as glTF, 3D Tiles and I3S. Mosaic is for authoring, exchanging and combining the data.

## Standard gaps

* **1.0.** Stabilise the file and API standards, currently versioned `post-alpha`.
* **glTF as a serialization.** An alternative to the `.tsr` ZIP: a Mosaic file stored as glTF/GLB, so existing glTF tooling can read, store and transport Mosaic files directly.
* **Branches and merges.** A model's history is one line today: concurrent work is rebased onto the latest version, not merged. Branches and merges would add real complexity to the standard and to every implementation. That trade-off should be weighed against a proven use case.
* **Tamper-evident history.** Every version records who made it, when and on top of what, but versions carry no hashes or signatures. Content hashes or signed versions would make the history tamper-evident. As with merges, the added complexity should be weighed against a proven use case.

## SDK gaps

These are steps in the SDK, not changes to the format: the format can already hold this data. We want to take them to further illustrate which use cases Mosaic can handle.

* **Complete glTF round-tripping.** Carry glTF extensions (`KHR_*`, `EXT_*` and vendor extensions), `extras`, morph targets and sparse accessors through import and composition. Today the core metallic-roughness subset round-trips losslessly, and the rest is reported as a warning on import.
* **Georeferencing.** Place models on the Earth: a component that says which coordinate reference system a node's coordinates are in, and where its local origin lies in that system, using OGC CRS URIs. The IFC converter will fill it from `IfcMapConversion` and `IfcProjectedCRS`.
* **SPARQL.** Implement the SPARQL endpoint the API standard already specifies, with a mapping of nodes and components to RDF. The reference server currently answers it with `501 Not Implemented`.
* **Parametric and exact geometry.** The reference converters store geometry as triangles (glTF). Show B-rep or parametric geometry carried as components with their own schemas, written and read by the SDK.

## Documentation

See the [documentation](https://tomvandig.github.io/mosaic/dist/docs) 

## License

License pending

## Contributing

Contributions are currently not accepted, though tickets with suggestions are considered & appreciated.

## Acknowledgement


