/**
 * The import-table reader behind the "a Windows binary links its C runtime statically" check
 * (`scripts/pe-imports.mjs`, run by `scripts/host-bundle.mjs`), on a PE file built here byte by byte: no Windows
 * toolchain and no fixture file. Whether a real `neore-host.exe` passes is proved by the Windows CI jobs.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkStaticRuntime, peImports, runtimeImports } from "../scripts/pe-imports.mjs";

/** One section at RVA 0x1000, file offset 0x200, holding the import descriptors followed by the names. */
const SECTION_RVA = 0x10_00;
const SECTION_RAW = 0x02_00;

const makePe = (dlls: ReadonlyArray<string>, options: { noDirectory?: boolean; pe32?: boolean } = {}): Buffer => {
    const pe32 = options.pe32 ?? false;
    const peOffset = 0x80;
    const optionalSize = pe32 ? 224 : 240;
    const optional = peOffset + 24;
    const sectionTable = optional + optionalSize;
    const descriptors = (dlls.length + 1) * 20;
    const nameBytes = dlls.map((dll) => Buffer.from(`${dll}\0`, "latin1"));
    const total = SECTION_RAW + descriptors + nameBytes.reduce((sum, name) => sum + name.length, 0);
    const file = Buffer.alloc(total);

    file.writeUInt16LE(0x5a_4d, 0);
    file.writeUInt32LE(peOffset, 0x3c);
    file.writeUInt32LE(0x00_00_45_50, peOffset);
    file.writeUInt16LE(1, peOffset + 6);
    file.writeUInt16LE(optionalSize, peOffset + 20);
    file.writeUInt16LE(pe32 ? 0x1_0b : 0x2_0b, optional);
    // The import directory: the second data directory, 120 bytes into a PE32+ optional header and 104 into a PE32 one.
    file.writeUInt32LE(options.noDirectory ? 0 : SECTION_RVA, optional + (pe32 ? 104 : 120));
    // The section header: virtual size at +8, virtual address at +12, raw size at +16, raw pointer at +20.
    file.writeUInt32LE(total - SECTION_RAW, sectionTable + 8);
    file.writeUInt32LE(SECTION_RVA, sectionTable + 12);
    file.writeUInt32LE(total - SECTION_RAW, sectionTable + 16);
    file.writeUInt32LE(SECTION_RAW, sectionTable + 20);

    let nameAt = SECTION_RAW + descriptors;

    nameBytes.forEach((name, index) => {
        file.writeUInt32LE(SECTION_RVA + (nameAt - SECTION_RAW), SECTION_RAW + index * 20 + 12);
        name.copy(file, nameAt);
        nameAt += name.length;
    });

    return file;
};

const NOT_PE = /not a PE file/u;
const NO_SIGNATURE = /no PE signature/u;
const NO_IMPORTS = /no imports at all/u;
const BAD_TEXT = (length: number) => Buffer.from("not an executable".padEnd(length, " "));

const directories: string[] = [];

afterEach(() => {
    for (const directory of directories) {
        rmSync(directory, { force: true, recursive: true });
    }

    directories.length = 0;
});

const onDisk = (bytes: Buffer): string => {
    const directory = mkdtempSync(path.join(tmpdir(), "neore-pe-"));

    directories.push(directory);

    const file = path.join(directory, "neore-host.exe");

    writeFileSync(file, bytes);

    return file;
};

describe("peImports", () => {
    it("lists the DLLs of a PE32+ file in order", () => {
        expect(peImports(makePe(["KERNEL32.dll", "bcrypt.dll", "VCRUNTIME140.dll"]))).toEqual(["KERNEL32.dll", "bcrypt.dll", "VCRUNTIME140.dll"]);
    });

    it("reads a PE32 file, whose data directories start 16 bytes earlier", () => {
        expect(peImports(makePe(["KERNEL32.dll", "MSVCP140.dll"], { pe32: true }))).toEqual(["KERNEL32.dll", "MSVCP140.dll"]);
    });

    it("returns nothing for a file with no import directory", () => {
        expect(peImports(makePe([], { noDirectory: true }))).toEqual([]);
    });

    it("refuses a file that is not a PE file", () => {
        expect(() => peImports(BAD_TEXT(0x1_00))).toThrow(NOT_PE);
        expect(() => peImports(Buffer.alloc(8))).toThrow(NOT_PE);

        const noSignature = makePe(["KERNEL32.dll"]);

        noSignature.writeUInt32LE(0, 0x80);

        expect(() => peImports(noSignature)).toThrow(NO_SIGNATURE);
    });
});

describe("runtimeImports", () => {
    it("names the Visual C++ runtime, whatever its case or version suffix", () => {
        expect(runtimeImports(makePe(["KERNEL32.dll", "VCRUNTIME140.dll", "vcruntime140_1.dll", "MSVCP140.dll", "msvcp140_atomic_wait.dll"]))).toEqual([
            "VCRUNTIME140.dll",
            "vcruntime140_1.dll",
            "MSVCP140.dll",
            "msvcp140_atomic_wait.dll",
        ]);
    });

    it("names the runtime's own libraries for threads and OpenMP, which a C++ engine can pull in", () => {
        expect(runtimeImports(makePe(["KERNEL32.dll", "CONCRT140.dll", "VCOMP140.DLL"]))).toEqual(["CONCRT140.dll", "VCOMP140.DLL"]);
    });

    it("names the Universal CRT forwarders but not the operating system's own api-ms-win-core set", () => {
        expect(runtimeImports(makePe(["api-ms-win-crt-runtime-l1-1-0.dll", "api-ms-win-core-synch-l1-2-0.dll", "ntdll.dll", "ucrtbase.dll"]))).toEqual([
            "api-ms-win-crt-runtime-l1-1-0.dll",
        ]);
    });

    it("finds nothing in a binary that links the runtime statically", () => {
        expect(runtimeImports(makePe(["KERNEL32.dll", "ntdll.dll", "bcrypt.dll", "ws2_32.dll", "userenv.dll"]))).toEqual([]);
    });
});

describe("checkStaticRuntime", () => {
    it("returns the runtime imports of a file on disk", () => {
        const dirty = onDisk(makePe(["KERNEL32.dll", "VCRUNTIME140.dll"]));
        const clean = onDisk(makePe(["KERNEL32.dll"]));

        expect(checkStaticRuntime(dirty)).toEqual(["VCRUNTIME140.dll"]);
        expect(checkStaticRuntime(clean)).toEqual([]);
    });

    it("fails on a file with no imports, so an unread table cannot pass as a clean one", () => {
        const empty = onDisk(makePe([], { noDirectory: true }));

        expect(() => checkStaticRuntime(empty)).toThrow(NO_IMPORTS);
    });

    it("fails on a file that is not a PE file", () => {
        const text = onDisk(BAD_TEXT(0x1_00));

        expect(() => checkStaticRuntime(text)).toThrow(NOT_PE);
    });
});
