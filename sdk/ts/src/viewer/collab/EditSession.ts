import { LoadMosaicFile, MosaicFile, WriteMosaicFile } from "../../MosaicFile.ts";
import { Operation, Type, type ComponentElement, type NodeElement } from "../../MosaicIndexFile.ts";
import { operationOf } from "../../ComponentReference.ts";
import { newVersion, orderSections } from "../../Versions.ts";

/**
 * Several people editing one archive at once.
 *
 * Everyone starts from the same archive and exchanges *edits*, and an edit is Mosaic all the
 * way through: a `.tsr` holding one section, with the rows it sets. It can be opened, diffed,
 * federated or published like any other archive -- which is what lets the same edits travel
 * through the tessera API later, each published as a version, as easily as between tabs now.
 *
 * Every participant keeps the whole log of edits, adds each one to its archive as it arrives,
 * and answers a newcomer with what it has seen, which is how someone who joins late catches
 * up. How edits travel is an `EditTransport`'s business; nothing here depends on which.
 *
 * Each edit is a version of the archive's tessera, made on the newest version its author
 * had: so an edit made after seeing another names it, or something after it, and comes
 * after it. Conflicts are settled by Mosaic's own rule, that the chain decides which of two
 * sections wins -- further along wins, and of two made at once, the same one everywhere.
 * The archive puts every edit where its chain says however it arrived, so every participant
 * ends up with the same picture: late, repeated or out-of-order arrivals included.
 */

/** The `application` an edit's section is written by. */
export const EDIT_APPLICATION = "mosaic edit";

/**
 * One component set on one node, or taken off it.
 *
 * A delete is Mosaic's own DELETE: a reference with that operation and no row, which takes
 * away whatever the sections before it gave that reference. Removing a part from what is
 * drawn is a delete of the `core::child` link its parent has to it -- whose reference id is
 * the child's node id -- so the part is left as it was, only no longer placed there.
 */
export interface EditOp {
    /** The Mosaic node id. */
    node: string;
    /** The component type, such as `core::transform`. */
    type: string;
    /** The component's new value, as its table row holds it; nothing for a delete. */
    value: unknown;
    /**
     * The reference id, when the op names it rather than the node already having one of
     * this type -- as a `core::child` link does, whose id is the child.
     */
    ref?: string;
    /** Takes the reference away, rather than setting it. */
    delete?: true;
}

/** One edit: an archive of one section, and what its header says. */
export interface Edit {
    /** The version it is: unique, so an edit that arrives twice is added once. */
    id: string;
    /** The tessera it is a version of: the archive being edited. */
    tessera: string;
    /** The version it was made on: the newest its author had. */
    previousVersion?: string;
    /** Who made it: the section's author. */
    author: string;
    time: string;
    message: string;
    /** The archive. */
    file: MosaicFile;
    /** The archive as it travels: the `.tsr` bytes. */
    bytes: Uint8Array;
}

/**
 * How edits get from one participant to the others. What it carries is `.tsr` bytes.
 *
 * A transport only carries edits: it does not read, order or deduplicate them -- the session
 * does -- so it may deliver one more than once, or deliver the sender's own back.
 */
export interface EditTransport {
    /**
     * Starts listening, and finds out what was edited before this participant joined.
     *
     * From the moment this is called, every edit anyone sends is handed to `receive`. It
     * resolves with the edits made before joining, as far as it can find them. `known`
     * gives the edits this participant holds, for transports where participants answer
     * each other's catching up rather than a server doing it.
     */
    join(receive: (tsr: Uint8Array) => void, known: () => Uint8Array[]): Promise<Uint8Array[]>;
    /** Sends one edit to everyone else. */
    send(tsr: Uint8Array): Promise<void>;
    /** Stops listening and answering. */
    leave(): void;
}

/** What an archive builder needs to know about the archive being edited. */
export interface EditContext {
    /**
     * The newest version of the archive a node is edited in, and its tessera: what an edit
     * to the node is made on. Nothing for an archive with no versions yet.
     */
    headOf(node: string): { tessera: string; version: string } | undefined;
    /**
     * The reference id the node already gives this component, so the edit replaces it
     * rather than sitting beside it.
     */
    referenceOf(node: string, type: string): string;
    /** The schema of a component type, for the edit's table; the node says which archive. */
    schemaOf(node: string, type: string): unknown;
}

/** Writes an edit as an archive: one section, its header, and one row per op. */
export function editFile(
    about: { id: string; tessera: string; previousVersion?: string; author: string; time: string; message: string },
    ops: EditOp[],
    context: EditContext,
): MosaicFile {
    const file = new MosaicFile();
    const nodes = new Map<string, NodeElement>();

    const nodeOf = (id: string) => {
        let node = nodes.get(id);
        if (!node) {
            node = { id, components: [] };
            nodes.set(id, node);
        }
        return node;
    };

    for (const op of ops) {
        if (op.delete) {
            // No row, so no table either: the type says what is going, the id which one.
            const reference: ComponentElement = {
                type: op.type,
                id: op.ref ?? context.referenceOf(op.node, op.type),
                operation: Operation.Delete,
            };
            nodeOf(op.node).components!.push(reference);
            continue;
        }
        if (!file.serializedComponents.has(op.type)) {
            file.serializedComponents.set(op.type, []);
            file.index.componentTables.push({ filename: `${op.type}.ndjson`, type: Type.Ndjson, schema: context.schemaOf(op.node, op.type) });
        }
        const rows = file.serializedComponents.get(op.type)!;
        const index = rows.push(JSON.stringify(op.value)) - 1;
        nodeOf(op.node).components!.push({ type: op.type, id: op.ref ?? context.referenceOf(op.node, op.type), index });
    }

    file.AddSection({
        header: {
            id: about.tessera,
            version: about.id,
            ...(about.previousVersion !== undefined ? { previousVersion: about.previousVersion } : {}),
            application: EDIT_APPLICATION,
            author: about.author,
            timestamp: about.time,
            message: about.message,
        },
        nodes: [...nodes.values()],
    });
    return file;
}

/** Reads an edit from its bytes; throws if it is not an archive of one edit section. */
export async function readEdit(bytes: Uint8Array): Promise<Edit> {
    const file = await LoadMosaicFile(bytes);
    const [section, ...more] = file.index.sections;
    if (!section || more.length > 0) throw new Error("an edit is an archive of exactly one section");
    const { header } = section;
    return {
        id: header.version,
        tessera: header.id,
        ...(header.previousVersion !== undefined ? { previousVersion: header.previousVersion } : {}),
        author: header.author,
        time: header.timestamp,
        message: header.message,
        file,
        bytes,
    };
}

/** The ops an edit carries, read back out of its section. */
export function opsOf(edit: Edit): EditOp[] {
    return opsIn(edit.file);
}

/** The ops an edit's archive carries: what `opsOf` reads, from the archive alone. */
export function opsIn(file: MosaicFile): EditOp[] {
    const ops: EditOp[] = [];
    for (const node of file.index.sections[0]?.nodes ?? []) {
        for (const ref of node.components ?? []) {
            if (operationOf(ref) === Operation.Delete) {
                ops.push({ node: node.id, type: ref.type, value: undefined, ref: ref.id, delete: true });
                continue;
            }
            const row = ref.index === undefined ? undefined : file.serializedComponents.get(ref.type)?.[ref.index];
            if (row !== undefined) ops.push({ node: node.id, type: ref.type, value: JSON.parse(row) });
        }
    }
    return ops;
}

export interface EditSessionOptions {
    transport: EditTransport;
    /** This participant's id, which is the author of its edits; a fresh one when left out. */
    author?: string;
    /** What building an edit needs to know about the archive. */
    context: EditContext;
    /**
     * Adds an edit to the archive -- in its place in the order, not simply at the end.
     * Called once per edit, for this participant's own edits too, with `remote` false, so
     * there is one way an edit gets into the archive.
     */
    apply: (edit: Edit, remote: boolean) => void;
}

/** One participant's side of an editing session. */
export class EditSession {
    readonly author: string;

    private readonly transport: EditTransport;
    private readonly context: EditContext;
    private readonly applyEdit: EditSessionOptions["apply"];
    /** Every edit seen, by version. */
    private readonly log = new Map<string, Edit>();
    /** Edits are read one at a time, in the order they came, since reading is async. */
    private queue: Promise<unknown> = Promise.resolve();

    constructor(options: EditSessionOptions) {
        this.transport = options.transport;
        this.context = options.context;
        this.applyEdit = options.apply;
        this.author = options.author ?? crypto.randomUUID();
    }

    /**
     * Joins: listens for edits, and adds what was edited before this participant came.
     * Resolves with how many edits that was.
     */
    async join(): Promise<number> {
        const history = await this.transport.join(
            bytes => void this.receive(bytes).catch(() => {}),
            () => this.edits().map(edit => edit.bytes),
        );
        let caught = 0;
        for (const bytes of history) {
            try { if (await this.receive(bytes)) caught++; } catch { /* not an edit; skipped */ }
        }
        return caught;
    }

    /** Every edit seen so far, oldest first: in the order of their chain. */
    edits(): Edit[] {
        const placed = [...this.log.values()].map(edit => ({
            edit,
            header: { id: edit.tessera, version: edit.id, previousVersion: edit.previousVersion },
        }));
        return orderSections(placed).map(entry => entry.edit);
    }

    /**
     * Makes an edit here: writes it as an archive, adds it, and sends it to everyone else.
     * It is made on the archive's newest version, so it comes after every edit seen so far.
     */
    async make(ops: EditOp[], message = ""): Promise<Edit> {
        const head = ops[0] ? this.context.headOf(ops[0].node) : undefined;
        const about = {
            id: newVersion(),
            tessera: head?.tessera ?? newVersion(),
            ...(head ? { previousVersion: head.version } : {}),
            author: this.author,
            time: new Date().toISOString(),
            message,
        };
        const file = editFile(about, ops, this.context);
        const edit: Edit = { ...about, file, bytes: await WriteMosaicFile(file) };
        await this.serially(async () => this.take(edit, false));
        await this.transport.send(edit.bytes);
        return edit;
    }

    /** An edit from elsewhere, as bytes. Adds it, unless it was seen before; says which. */
    receive(bytes: Uint8Array): Promise<boolean> {
        return this.serially(async () => {
            const edit = await readEdit(bytes);
            if (this.log.has(edit.id)) return false;
            this.take(edit, edit.author !== this.author);
            return true;
        });
    }

    leave(): void {
        this.transport.leave();
    }

    private serially<T>(work: () => Promise<T>): Promise<T> {
        const next = this.queue.then(work);
        this.queue = next.catch(() => {});
        return next;
    }

    private take(edit: Edit, remote: boolean): void {
        this.log.set(edit.id, edit);
        this.applyEdit(edit, remote);
    }
}

/** A transport that goes nowhere: a session on its own. Useful for tests. */
export class LocalTransport implements EditTransport {
    async join(): Promise<Uint8Array[]> { return []; }
    async send(): Promise<void> {}
    leave(): void {}
}
