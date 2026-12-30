// What the builds of the two speech helpers share (`build-dictation-helper.mjs`, `build-tinyasr-helper.mjs`): where a build goes, and the
// checks that the finished program starts on a machine that has nothing but its system. No side effects: a script imports it.
import { execFileSync } from "node:child_process";

import { checkStaticRuntime } from "./pe-imports.mjs";

// The oldest macOS the app runs on: Electron 45's own LSMinimumSystemVersion. A helper must not require more.
export const MACOS_MINIMUM = "13.0";

const BUILDER_OS = { darwin: "mac", linux: "linux", win32: "win" };

/** The folder of a build, in electron-builder's own names for `${os}-${arch}`. */
export const builderFolder = (arch) => {
    const builderOs = BUILDER_OS[process.platform];

    if (builderOs === undefined || !["arm64", "x64"].includes(arch)) {
        throw new Error(`no helper build for ${process.platform}-${arch}`);
    }

    return `${builderOs}-${arch}`;
};

const isNewer = (found, allowed) => {
    const [foundMajor = 0, foundMinor = 0] = found.split(".").map(Number);
    const [allowedMajor = 0, allowedMinor = 0] = allowed.split(".").map(Number);

    return foundMajor > allowedMajor || (foundMajor === allowedMajor && foundMinor > allowedMinor);
};

const checkMac = (binary) => {
    const loadCommands = execFileSync("otool", ["-l", binary], { encoding: "utf8" });
    // LC_BUILD_VERSION names it `minos`; the older LC_VERSION_MIN_MACOSX names it `version`.
    const minimum = /LC_BUILD_VERSION[\s\S]*?minos (\S+)|LC_VERSION_MIN_MACOSX[\s\S]*?version (\S+)/.exec(loadCommands);
    const found = minimum?.[1] ?? minimum?.[2];

    if (found === undefined) {
        throw new Error("otool reported no minimum macOS version for the helper");
    }

    if (isNewer(found, MACOS_MINIMUM)) {
        throw new Error(`the helper needs macOS ${found}, above the app's minimum ${MACOS_MINIMUM}`);
    }
};

const checkLinux = (binary, { isStatic, maxGlibc }) => {
    const needed = [...execFileSync("readelf", ["-d", binary], { encoding: "utf8" }).matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/gu)].map(
        (match) => match[1],
    );

    if (isStatic) {
        if (needed.length > 0) {
            throw new Error(`the helper has to be static and depends on ${needed.join(", ")}`);
        }

        return;
    }

    // Only the C library and what ships with it: anything else (libgomp, libstdc++) may be absent on the user's machine.
    const unexpected = needed.filter((library) => !/^(?:ld-linux[\w.-]*|libc|libdl|libm|libpthread|librt)\.so(?:\.\d+)*$/u.test(library));

    if (unexpected.length > 0) {
        throw new Error(`the helper depends on ${unexpected.join(", ")}, which a user's machine may not have`);
    }

    const symbols = execFileSync("objdump", ["-T", binary], { encoding: "utf8" });
    const versions = [...symbols.matchAll(/GLIBC_(\d+\.\d+)/gu)].map((match) => match[1]);

    if (versions.length === 0) {
        throw new Error("the helper names no glibc version: it is linked with another C library, or static");
    }

    const newest = versions.reduce((one, other) => (isNewer(other, one) ? other : one));

    process.stdout.write(`the helper needs glibc ${newest}\n`);

    if (maxGlibc !== undefined && isNewer(newest, maxGlibc)) {
        throw new Error(`the helper needs glibc ${newest}, above the ${maxGlibc} the release is built for`);
    }
};

const checkWindows = (binary) => {
    // The static C++ runtime is linked in; what is left must be DLLs every Windows has. A Visual C++ redistributable DLL is not on a clean
    // machine.
    const unexpected = checkStaticRuntime(binary);

    if (unexpected.length > 0) {
        throw new Error(`the helper imports ${unexpected.join(", ")}, which a clean Windows install does not have`);
    }
};

/**
 * Throws when the built program would not start on a clean machine of this system. On Linux it is static (`isStatic`), or takes the C library
 * from the system and needs none newer than `maxGlibc`.
 */
export const checkHelper = (binary, linux = {}) => {
    if (process.platform === "darwin") {
        checkMac(binary);
    } else if (process.platform === "linux") {
        checkLinux(binary, linux);
    } else {
        checkWindows(binary);
    }
};
