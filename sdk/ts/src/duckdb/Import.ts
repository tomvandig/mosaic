import { MosaicFile } from "../MosaicFile.ts";
import { Type, type ComponentElement, type NodeElement, type SectionElement } from "../MosaicIndexFile.ts";
import { hasValue } from "../ComponentReference.ts";
import type { MosaicDatabase } from "./Export.ts";
import { componentFromRow, quoteIdentifier } from "./SqlTypes.ts";
import { orderSections } from "../Versions.ts";

export interface ReadOptions {
    /** Read only these archives, by file id. Everything, in insertion order, by default. */
    files?: string[];
    /**
     * Read an archive only as far as one of its sections, by its ordinal: the version that
     * section is, and those before it. The rest of the archive is left out, as if not yet
     * written. Keyed by file id; an archive not named is read whole.
     */
    through?: Record<string, number>;
}

export interface DatabaseFile {
    fileId: string;
    ordinal: number;
    source: string;
    sections: number;
}

/** The archives a database holds, in the order they were inserted. */
export async function listFiles(database: MosaicDatabase): Promise<DatabaseFile[]> {
    const rows = await database.all(
        `SELECT f.file_id, f.ordinal, f.source, count(s.ordinal) AS sections
         FROM mosaic_file f
         LEFT JOIN mosaic_section s ON s.file_id = f.file_id
         GROUP BY 1, 2, 3
         ORDER BY f.ordinal, f.file_id`,
    );

    return rows.map(row => ({
        fileId: String(row.file_id),
        ordinal: Number(row.ordinal ?? 0),
        source: String(row.source ?? ""),
        sections: Number(row.sections ?? 0),
    }));
}

function sqlList(values: string[]): string {
    return values.map(value => `'${value.replace(/'/g, "''")}'`).join(", ");
}

/**
 * Rebuilds a single Mosaic file from everything a database holds.
 *
 * Each archive kept its own component tables, so its references count from its own zero.
 * Reading them back into one file lays the rows of each type end to end and shifts every
 * reference by where its archive's rows begin -- the same thing federating two files does,
 * done in one pass. Sections keep the order the archives were inserted in, so a later
 * archive still layers over an earlier one when the result is collapsed.
 */
export async function readMosaicFile(database: MosaicDatabase, options: ReadOptions = {}): Promise<MosaicFile> {
    const available = await listFiles(database);
    const wanted = options.files
        ? available.filter(file => options.files!.includes(file.fileId))
        : available;

    if (options.files) {
        const missing = options.files.filter(id => !available.some(file => file.fileId === id));
        if (missing.length > 0) throw new Error(`The database has no archive called ${missing.join(", ")}`);
    }
    if (wanted.length === 0) throw new Error(`The database holds no archives`);

    const fileIds = wanted.map(file => file.fileId);
    const scope = `file_id IN (${sqlList(fileIds)})`;
    /** The sections read: every one, except past where an archive is read through. */
    const cut = (ordinal: string) => Object.entries(options.through ?? {})
        .map(([file, last]) => ` AND NOT (file_id = '${file.replace(/'/g, "''")}' AND ${ordinal} > ${Math.trunc(last)})`)
        .join("");

    const result = new MosaicFile();
    const [version] = await database.all(
        `SELECT mosaic_version FROM mosaic_file WHERE ${scope} ORDER BY ordinal LIMIT 1`);
    result.index.header.mosaicVersion = String(version?.mosaic_version ?? "post-alpha");

    // --- component rows, laid end to end, remembering where each archive starts ---
    const tables = await database.all(
        `SELECT DISTINCT type, filename, format, schema FROM mosaic_component_table WHERE ${scope}`);
    const declared = new Map(tables.map(row => [String(row.type), row]));

    // Types that have rows but were never declared still have a table in the database.
    const stored = await database.all(
        `SELECT DISTINCT type FROM mosaic_component_ref WHERE ${scope} AND idx >= 0 ORDER BY type`);
    const types = [...new Set([...declared.keys(), ...stored.map(row => String(row.type))])].sort();

    /** Where a given archive's rows of a given type begin in the merged table. */
    const offsets = new Map<string, number>();

    for (const type of types) {
        const columns = await database.componentColumns(type);
        const rows = await database.all(
            `SELECT * FROM ${quoteIdentifier(type)} WHERE ${scope} ORDER BY file_id, idx`);
        if (rows.length === 0 && !declared.has(type)) continue;

        // Group by archive so the offsets follow the order the archives were inserted in.
        const byFile = new Map<string, string[]>();
        for (const row of rows) {
            const list = byFile.get(String(row.file_id)) ?? [];
            list.push(JSON.stringify(componentFromRow(columns, row)));
            byFile.set(String(row.file_id), list);
        }

        for (const fileId of fileIds) {
            offsets.set(`${fileId}\u0000${type}`, result.serializedComponents.get(type)?.length ?? 0);
            for (const line of byFile.get(fileId) ?? []) result.addSerializedComponent(type, line);
        }

        const table = declared.get(type);
        result.index.componentTables.push({
            filename: table ? String(table.filename) : `${type}.ndjson`,
            type: table && String(table.format) === Type.Parquet ? Type.Parquet : Type.Ndjson,
            schema: table?.schema !== undefined && table.schema !== null
                ? (typeof table.schema === "string" ? JSON.parse(table.schema) : table.schema)
                : {},
        });
    }

    // --- sections, with every reference shifted to the merged tables --------------
    const sections = await database.all(
        `SELECT s.file_id, s.ordinal, s.section_id, s.message, s.version, s.previous_version,
                s.author, s.timestamp, s.application
         FROM mosaic_section s
         JOIN mosaic_file f ON f.file_id = s.file_id
         WHERE s.${scope}${cut("s.ordinal").replaceAll("file_id", "s.file_id")}
         ORDER BY f.ordinal, s.ordinal`);

    const nodes = await database.all(
        `SELECT file_id, section_ordinal, node_ordinal, node_id FROM mosaic_node WHERE ${scope}${cut("section_ordinal")}
         ORDER BY file_id, section_ordinal, node_ordinal`);

    const references = await database.all(
        `SELECT file_id, section_ordinal, node_id, ordinal, type, ref_id, idx, operation
         FROM mosaic_component_ref WHERE ${scope}${cut("section_ordinal")}
         ORDER BY file_id, section_ordinal, node_id, ordinal`);

    const referencesByNode = new Map<string, ComponentElement[]>();
    for (const row of references) {
        const key = `${row.file_id}\u0000${row.section_ordinal}\u0000${row.node_id}`;
        const index = Number(row.idx);
        const reference: ComponentElement = {
            type: String(row.type),
            id: String(row.ref_id),
            index,
            operation: row.operation as ComponentElement["operation"],
        };

        // A reference with no value points at nothing, so there is nothing to shift.
        if (hasValue(reference)) {
            reference.index = index + (offsets.get(`${row.file_id}\u0000${reference.type}`) ?? 0);
        }

        const list = referencesByNode.get(key) ?? [];
        list.push(reference);
        referencesByNode.set(key, list);
    }

    const nodesBySection = new Map<string, NodeElement[]>();
    for (const row of nodes) {
        const key = `${row.file_id}\u0000${row.section_ordinal}`;
        const components = referencesByNode.get(`${key}\u0000${row.node_id}`) ?? [];
        const list = nodesBySection.get(key) ?? [];
        list.push({ id: String(row.node_id), components });
        nodesBySection.set(key, list);
    }

    for (const row of sections) {
        const section: SectionElement = {
            header: {
                id: String(row.section_id ?? ""),
                version: String(row.version ?? ""),
                ...(row.previous_version !== null && row.previous_version !== undefined
                    ? { previousVersion: String(row.previous_version) } : {}),
                message: String(row.message ?? ""),
                author: String(row.author ?? ""),
                timestamp: String(row.timestamp ?? ""),
                application: String(row.application ?? ""),
            },
            nodes: nodesBySection.get(`${row.file_id}\u0000${row.ordinal}`) ?? [],
        };
        result.index.sections.push(section);
    }

    // Each archive is in chain order already; read together, the archives keep the order
    // they were inserted in, which is what puts an import beneath what imports it.
    result.index.sections = orderSections(result.index.sections);
    return result;
}
