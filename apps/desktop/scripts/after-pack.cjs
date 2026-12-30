// Flips the Electron fuses on the packed binary, before signing. electron-builder
// writes the ASAR integrity hash itself (it is read at runtime), so the
// EmbeddedAsarIntegrityValidation fuse is safe to turn on here.
//
// Also makes node-pty's `spawn-helper` (macOS prebuilds only) executable: its tarball ships the file without
// the execute bit, and a terminal cannot start a shell without it. This runs before signing, so the signed app keeps the mode.
// The same for the dictation helper (`whisper-cli`), which is spawned from outside the asar, and for the host binaries of
// `resources/neore-host` (`neore-host-<triple>`): the first-party agent runs the one for this machine from there, and the
// release artifacts pass through upload and download steps that drop file modes.
const { chmodSync, readdirSync } = require("node:fs");
const path = require("node:path");

/** @param {string} directory @returns {string[]} */
const findSpawnHelpers = (directory) =>
    readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && (entry.name === "spawn-helper" || entry.name === "whisper-cli" || /^neore-host-[\w-]+$/u.test(entry.name)))
        .map((entry) => path.join(entry.parentPath, entry.name));

/** @param {import("electron-builder").AfterPackContext} context */
module.exports = async function afterPack(context) {
    const { flipFuses, FuseV1Options, FuseVersion } = await import("@electron/fuses");
    const { appOutDir, electronPlatformName, packager } = context;
    // Linux names the binary after `executableName`; the other platforms after the product.
    const name = electronPlatformName === "linux" ? packager.executableName : packager.appInfo.productFilename;
    const extension = { darwin: ".app", mas: ".app", win32: ".exe" }[electronPlatformName] ?? "";

    if (electronPlatformName !== "win32") {
        for (const helper of findSpawnHelpers(appOutDir)) {
            chmodSync(helper, 0o755);
        }
    }

    await flipFuses(path.join(appOutDir, `${name}${extension}`), {
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableCookieEncryption]: true,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: false,
        [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
        // Without it Electron finds no page inside the asar, and every local window stays empty. It also lets a `file:` page read other
        // files and any site: ours have a policy that connects to nothing, and no other page is ever loaded from a file.
        [FuseV1Options.GrantFileProtocolExtraPrivileges]: true,
    });
};
