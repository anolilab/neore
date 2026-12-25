import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ConfigPlugin } from "expo/config-plugins";
import { withDangerousMod, withMainActivity } from "expo/config-plugins";

/** The folder expo-sharing's own plugin writes its iOS share extension to. */
const SHARE_EXTENSION = "expo-sharing-extension";

const DISPLAY_NAME = "<key>CFBundleDisplayName</key>\n    <string>$(PRODUCT_NAME)</string>";

const SUPER_ON_CREATE = "super.onCreate(null)";

/**
 * Android hands an activity its launch intent again when it restores it after the process was ended, and when it is
 * reopened from Recents. expo-sharing would read such an intent as a new share, for whoever is signed in by then.
 */
const FORGET_TAKEN_SHARE = `val isShare = intent?.action == android.content.Intent.ACTION_SEND || intent?.action == android.content.Intent.ACTION_SEND_MULTIPLE
    val isRepeat = savedInstanceState != null || ((intent?.flags ?: 0) and android.content.Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    if (isShare && isRepeat) {
      setIntent(android.content.Intent(this, MainActivity::class.java).setAction(android.content.Intent.ACTION_MAIN))
    }
    `;

/** `text` with `from` replaced once. A template that changed fails the prebuild instead of dropping the change unseen. */
const replaceOnce = (text: string, from: string, to: string, file: string): string => {
    if (text.split(from).length !== 2) {
        throw new Error(`with-share-in: ${file} no longer holds "${from}" exactly once. Update the plugin.`);
    }

    return text.replace(from, () => to);
};

/**
 * What expo-sharing's plugin leaves out: the share sheet names the app, not the extension's target, and Android does not
 * open the same share twice. Listed before expo-sharing in `app.json`: mods run last-added first.
 */
const withShareIn: ConfigPlugin = (config) => {
    const named = withDangerousMod(config, [
        "ios",
        (moduleConfig) => {
            const file = path.join(moduleConfig.modRequest.platformProjectRoot, SHARE_EXTENSION, "Info.plist");
            const plist = readFileSync(file, "utf8");

            writeFileSync(file, replaceOnce(plist, DISPLAY_NAME, DISPLAY_NAME.replace("$(PRODUCT_NAME)", () => moduleConfig.name), file));

            return moduleConfig;
        },
    ]);

    return withMainActivity(named, (moduleConfig) => {
        const { contents, path: file } = moduleConfig.modResults;

        if (contents.includes(FORGET_TAKEN_SHARE)) {
            return moduleConfig;
        }

        return {
            ...moduleConfig,
            modResults: { ...moduleConfig.modResults, contents: replaceOnce(contents, SUPER_ON_CREATE, `${FORGET_TAKEN_SHARE}${SUPER_ON_CREATE}`, file) },
        };
    });
};

export default withShareIn;
