/** Keys sealed by the operating system (Keychain, DPAPI, the Linux secret service) through Electron. */
import type { SafeStorage } from "electron";

import type { KeyVault } from "./registry";

export const systemVault = (storage: SafeStorage, platform: NodeJS.Platform = process.platform): KeyVault => {
    return {
        decrypt: (sealed) => storage.decryptString(Buffer.from(sealed, "base64")),
        encrypt: (key) => storage.encryptString(key).toString("base64"),
        // Without a secret service Linux "encrypts" with a password written in Chromium's source.
        isAvailable: () => storage.isEncryptionAvailable() && (platform !== "linux" || storage.getSelectedStorageBackend() !== "basic_text"),
    };
};
