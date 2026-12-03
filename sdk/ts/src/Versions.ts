import { Convert, type MosaicIndexFile, type SectionHeader } from "./MosaicIndexFile.ts";

/**
 * Versions, and the chain that orders them.
 *
 * Every section of an archive is a version of one tessera: its header names the tessera
 * (`id`), the version it is (`version`), and the version of the same tessera it was made on
 * (`previousVersion`, left out for the first). The versions of a tessera form a chain, and
 * the chain is what decides which of two sections wins where both set the same thing. The
 * order sections are written in is not: a file whose sections arrive in any order reads the
 * same.
 *
 * Two versions made on the same one are concurrent -- two people editing at once. They are
 * put in a single order all the same, so everyone holding the same versions draws the same
 * thing: the one further from the start of the chain comes later, and between equals, the
 * greater version id. A version made after seeing others names the newest of them, so it is
 * further along than all of them, and comes after.
 *
 * Tesserae have no order between them, and one tessera's history says nothing about
 * another's: two authors changing their tesserae on the same day need not have seen each
 * other's changes, then or ever. Combining tesserae -- by import or by federation -- takes
 * one version of each, the latest unless another is asked for, and lays them over one
 * another: an import beneath what imports it, federation in the order asked for. That is
 * the work of whatever combines them; nothing here looks across tesserae.
 */

/** The header fields that place a section in the chain. */
export type Versioned = { header: Pick<SectionHeader, "id" | "version" | "previousVersion"> };

/** A fresh version id, for a version nobody has made before. */
export function newVersion(): string {
    return globalThis.crypto.randomUUID();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
    return typeof value === "string" && UUID.test(value);
}

// --- the order --------------------------------------------------------------

/**
 * The sections, each tessera's in the order of its chain.
 *
 * Each tessera keeps the places its sections hold in the list, and its sections are put
 * back into those places in chain order. So the chain decides everything within a tessera
 * and nothing between two: how tesserae lie over one another is however they were combined,
 * which this leaves as it found it. Returns a new list; the one given is left as it is.
 */
export function orderSections<T extends Versioned>(sections: readonly T[]): T[] {
    const places = new Map<string, number[]>();
    sections.forEach((section, place) => {
        const tessera = section.header.id;
        if (!places.has(tessera)) places.set(tessera, []);
        places.get(tessera)!.push(place);
    });

    const ordered = sections.slice();
    for (const held of places.values()) {
        if (held.length < 2) continue;
        const { ordered: chained } = arrange(held.map(place => sections[place]!));
        held.forEach((place, i) => { ordered[place] = chained[i]!; });
    }
    return ordered;
}

/**
 * Throws unless each tessera's versions in a list are one chain.
 *
 * A chain may fork -- versions made on the same one are concurrent, two first versions
 * included -- but all of it has to meet. Versions of one tessera that start from different
 * places, none made on the other, are two chains, as two git branches are: laying them over
 * one another shows nothing that ever existed, so a file holding them is refused rather than
 * read. So is one whose versions are made on each other in a circle.
 */
export function checkOneChain(sections: readonly Versioned[]): void {
    const byTessera = new Map<string, Versioned[]>();
    for (const section of sections) {
        const tessera = section.header.id;
        if (!byTessera.has(tessera)) byTessera.set(tessera, []);
        byTessera.get(tessera)!.push(section);
    }

    for (const [tessera, members] of byTessera) {
        const { starts, caught } = arrange(members);
        if (starts.length > 1) {
            const from = starts.map(on => on === NOTHING ? "nothing" : `version ${on}`).join(", ");
            throw new Error(`The versions of tessera ${tessera} are not one chain: they start from ${starts.length} `
                + `places that never meet (made on ${from}). A file holds one chain of versions per tessera`);
        }
        if (caught.length > 0) {
            throw new Error(`Versions ${caught.join(", ")} of tessera ${tessera} are made on each other in a circle`);
        }
    }
}

/** What a first version is made on, as a chain's start. */
const NOTHING = "";

/**
 * One tessera's sections in the order of their chain, and how they hang together.
 *
 * A section whose previous version is not among them starts the chain: a first version,
 * made on nothing, or one made on a version this list does not hold -- an edit, say, made
 * on the archive it is sent to. Sections made on the same thing start it side by side, as
 * versions made on one version are wherever it is: two first versions are concurrent like
 * any other two, and neither is the latest by being written later. The chain is laid out
 * from its start, by how far along each version is and then by version id. A list whose
 * sections start from more than one place is more than one chain -- not a file, though the
 * order is still given here, one after another, for lists on their way to being one.
 * Sections caught in a cycle are kept, after the rest.
 *
 * The same version can be here more than once -- an archive and one that extends it,
 * merged, both holding its history. It is one version, so its copies stay together, in
 * the order written, where the version goes.
 */
function arrange<T extends Versioned>(members: readonly T[]): { ordered: T[]; starts: string[]; caught: string[] } {
    const copies = new Map<string, T[]>();
    for (const member of members) {
        const version = member.header.version;
        if (!copies.has(version)) copies.set(version, []);
        copies.get(version)!.push(member);
    }

    const children = new Map<string, string[]>();
    /** The chains' starts, by what they were made on: nothing, or a missing version. */
    const starts = new Map<string, string[]>();

    for (const [version, [first]] of copies) {
        const previous = first!.header.previousVersion;
        if (previous !== undefined && previous !== version && copies.has(previous)) {
            if (!children.has(previous)) children.set(previous, []);
            children.get(previous)!.push(version);
        } else {
            const on = previous === undefined || previous === version ? NOTHING : previous;
            if (!starts.has(on)) starts.set(on, []);
            starts.get(on)!.push(version);
        }
    }

    const ordered: T[] = [];
    const placed = new Set<string>();
    for (const start of starts.values()) {
        let level = [...start];
        while (level.length > 0) {
            level.sort(byVersionId);
            const next: string[] = [];
            for (const version of level) {
                if (placed.has(version)) continue;
                placed.add(version);
                ordered.push(...copies.get(version)!);
                next.push(...(children.get(version) ?? []));
            }
            level = next;
        }
    }
    const caught: string[] = [];
    for (const [version, held] of copies) {
        if (placed.has(version)) continue;
        caught.push(version);
        ordered.push(...held);
    }
    return { ordered, starts: [...starts.keys()], caught };
}

function byVersionId(a: string, b: string): number {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The newest version among sections already in order: of one tessera, or of whichever
 * tessera wrote last when none is named. What the next version of it is made on.
 */
export function headOf<T extends Versioned>(ordered: readonly T[], tesseraId?: string): T | undefined {
    for (let i = ordered.length - 1; i >= 0; i--) {
        const section = ordered[i]!;
        if (tesseraId === undefined || section.header.id === tesseraId) return section;
    }
    return undefined;
}

/**
 * Makes a run of sections new versions of a tessera, one after another, on top of `onto`.
 *
 * Each gets the tessera's id and a version id of its own, and is made on the one before it,
 * the first on `onto` -- or on nothing, for a tessera's first version. New ids rather than
 * the ones they had: a version made on something else is not the same version, any more
 * than a rebased commit is the same commit. Forks among them become one line, in the order
 * given. The headers are changed in place.
 */
export function rebaseOnto<T extends Versioned>(run: readonly T[], tesseraId: string, onto: string | undefined): void {
    let previous = onto;
    for (const section of run) {
        section.header.id = tesseraId;
        section.header.version = newVersion();
        if (previous === undefined) delete section.header.previousVersion;
        else section.header.previousVersion = previous;
        previous = section.header.version;
    }
}

// --- reading an index -------------------------------------------------------

/**
 * Reads an index from its JSON: checked against the format, refused unless each tessera's
 * versions in it are one chain, and its sections put in the order of that chain. Every
 * reader of an index goes through here, so everything after sees one order.
 */
export function readIndex(json: string): MosaicIndexFile {
    const index = Convert.toMosaicIndexFile(json);
    checkOneChain(index.sections);
    index.sections = orderSections(index.sections);
    return index;
}

// --- name-based ids -----------------------------------------------------------

/**
 * The namespace Mosaic's name-based ids live in: itself the version 5 uuid of the
 * project's address in the URL namespace, so it is a uuid nobody else will have picked.
 */
export const MOSAIC_NAMESPACE = "5f14f4ad-e49c-53d4-9684-0f289d1eb41a";

/**
 * A version 5 uuid: the same name, in the same namespace, always gives the same id. For
 * ids that have to come out the same every time -- a tessera named after a file, a version
 * named after what it holds -- rather than be new.
 */
export function nameUuid(name: string, namespace: string = MOSAIC_NAMESPACE): string {
    const space = namespace.replace(/-/g, "");
    const prefix = new Uint8Array(16);
    for (let i = 0; i < 16; i++) prefix[i] = parseInt(space.slice(i * 2, i * 2 + 2), 16);

    const text = new TextEncoder().encode(name);
    const message = new Uint8Array(16 + text.length);
    message.set(prefix);
    message.set(text, 16);

    const bytes = sha1(message).slice(0, 16);
    bytes[6] = (bytes[6]! & 0x0f) | 0x50;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;

    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** SHA-1, here because a uuid has to be made the same way in a browser as in node. */
function sha1(message: Uint8Array): Uint8Array {
    const blocks = Math.ceil((message.length + 9) / 64);
    const padded = new Uint8Array(blocks * 64);
    padded.set(message);
    padded[message.length] = 0x80;
    const view = new DataView(padded.buffer);
    const bits = message.length * 8;
    view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000));
    view.setUint32(padded.length - 4, bits >>> 0);

    let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
    const w = new Uint32Array(80);

    for (let block = 0; block < blocks; block++) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(block * 64 + i * 4);
        for (let i = 16; i < 80; i++) {
            const x = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
            w[i] = (x << 1) | (x >>> 31);
        }

        let a = h0, b = h1, c = h2, d = h3, e = h4;
        for (let i = 0; i < 80; i++) {
            let f: number, k: number;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
            else { f = b ^ c ^ d; k = 0xca62c1d6; }
            const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]!) >>> 0;
            e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
        }

        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }

    const out = new Uint8Array(20);
    const result = new DataView(out.buffer);
    [h0, h1, h2, h3, h4].forEach((word, i) => result.setUint32(i * 4, word));
    return out;
}
