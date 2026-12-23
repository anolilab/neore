// What a Windows executable or DLL imports, read from its PE headers with nothing but the standard library, so the same
// check runs on a build machine with no Windows toolchain and on a CI runner. No side effects: scripts and tests import it.
//
//   node scripts/pe-imports.mjs <file>...   print each file's imports and exit 1 if one needs a runtime a clean Windows lacks

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The names of the DLLs a PE file imports: the NT headers' import directory. Throws when the bytes are not a PE file. */
export const peImports = (file) => {
    if (file.length < 0x40 || file.readUInt16LE(0) !== 0x5a_4d) {
        throw new Error("not a PE file (no MZ header)");
    }

    const peOffset = file.readUInt32LE(0x3c);

    if (peOffset + 24 > file.length || file.readUInt32LE(peOffset) !== 0x00_00_45_50) {
        throw new Error("not a PE file (no PE signature)");
    }

    const sectionCount = file.readUInt16LE(peOffset + 6);
    const optionalSize = file.readUInt16LE(peOffset + 20);
    const optional = peOffset + 24;
    // The import directory is the second data directory; PE32+ (0x20b) keeps them 16 bytes later than PE32.
    const directory = optional + (file.readUInt16LE(optional) === 0x20b ? 120 : 104);
    const importRva = file.readUInt32LE(directory);
    const sections = Array.from({ length: sectionCount }, (_, index) => {
        const at = optional + optionalSize + index * 40;

        return {
            rawPointer: file.readUInt32LE(at + 20),
            size: Math.max(file.readUInt32LE(at + 8), file.readUInt32LE(at + 16)),
            virtualAddress: file.readUInt32LE(at + 12),
        };
    });
    const toOffset = (rva) => {
        const section = sections.find(({ size, virtualAddress }) => rva >= virtualAddress && rva < virtualAddress + size);

        if (section === undefined) {
            throw new Error("the import table points outside the file's sections");
        }

        return rva - section.virtualAddress + section.rawPointer;
    };
    const names = [];

    if (importRva === 0) {
        return names;
    }

    // One 20-byte descriptor per DLL, ended by an all-zero one; the name's RVA is its fourth field.
    for (let at = toOffset(importRva); file.readUInt32LE(at + 12) !== 0; at += 20) {
        const start = toOffset(file.readUInt32LE(at + 12));

        names.push(file.toString("latin1", start, file.indexOf(0, start)));
    }

    return names;
};

/**
 * The imports a statically linked C runtime leaves none of: the Visual C++ runtime (`vcruntime140`, `vcruntime140_1`,
 * `msvcp140`, ...), which a clean Windows install lacks, and the Universal CRT's forwarders (`api-ms-win-crt-*`). The
 * `api-ms-win-core-*` set is not here: those are the operating system's own and every Windows has them.
 */
const RUNTIME_IMPORT = /^(?:vcruntime140|msvcp140|api-ms-win-crt-)/iu;

/** The imports of `file` that need a C or C++ runtime DLL a clean Windows may not have. */
export const runtimeImports = (file) => peImports(file).filter((name) => RUNTIME_IMPORT.test(name));

/**
 * Reads `path` and returns its imports that need a runtime DLL. Throws on a file that is not a PE file and on one that
 * imports nothing at all: a Windows program always imports `kernel32`, so an empty table means the read went wrong, and
 * "nothing found" must not pass for it.
 */
export const checkStaticRuntime = (path) => {
    const file = readFileSync(path);
    const imports = peImports(file);

    if (imports.length === 0) {
        throw new Error(`${path} has no imports at all; the import table was not read`);
    }

    return imports.filter((name) => RUNTIME_IMPORT.test(name));
};

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
    const files = process.argv.slice(2);

    if (files.length === 0) {
        console.error("usage: pe-imports.mjs <file>...");
        process.exit(2);
    }

    let failed = false;

    for (const file of files) {
        try {
            const found = checkStaticRuntime(file);

            if (found.length > 0) {
                console.error(`${file} imports ${found.join(", ")}, which a clean Windows install does not have (link the C runtime statically)`);
                failed = true;
            } else {
                console.log(`${file} imports no C runtime DLL`);
            }
        } catch (error) {
            console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
            failed = true;
        }
    }

    process.exit(failed ? 1 : 0);
}
