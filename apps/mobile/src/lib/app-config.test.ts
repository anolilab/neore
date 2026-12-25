import { existsSync, readFileSync } from "node:fs";

import { MAX_ATTACHED_FILES } from "@neore/backend/document-limits";
import { UPLOAD_ALLOWED_MIME } from "@neore/backend/upload-file-types";
import { describe, expect, it } from "vitest";

const appConfig = JSON.parse(readFileSync(new URL("../../app.json", import.meta.url), "utf8")) as {
    expo: {
        android?: { adaptiveIcon?: { foregroundImage?: string } };
        icon?: string;
        plugins: unknown[];
        runtimeVersion?: { policy?: string };
        updates?: { checkAutomatically?: string; enabled?: boolean; fallbackToCacheTimeout?: number };
    };
};

describe("app.json update settings", () => {
    it("keys the runtime version on the native fingerprint, so an update never reaches a binary it does not fit", () => {
        expect(appConfig.expo.runtimeVersion).toEqual({ policy: "fingerprint" });
    });

    it("checks on load and never makes launch wait for the network", () => {
        expect(appConfig.expo.updates).toMatchObject({
            checkAutomatically: "ON_LOAD",
            enabled: true,
            fallbackToCacheTimeout: 0,
        });
    });
});

describe("app.json icons", () => {
    it.each([appConfig.expo.icon, appConfig.expo.android?.adaptiveIcon?.foregroundImage])("names a file that is there: %s", (path) => {
        expect(path).toBeDefined();
        expect(existsSync(new URL(`../../${path ?? ""}`, import.meta.url))).toBe(true);
    });
});

/** What the app tells a person before it uses the microphone, by the plugin that sets it: the last plugin's words win, so all say the same. */
const microphoneWords = appConfig.expo.plugins.flatMap((plugin) => {
    const words = Array.isArray(plugin) ? (plugin[1] as { microphonePermission?: string } | undefined)?.microphonePermission : undefined;

    return words === undefined ? [] : [words];
});

describe("app.json microphone text", () => {
    it("is the same in every plugin that sets it", () => {
        expect(microphoneWords).toHaveLength(3);
        expect(new Set(microphoneWords).size).toBe(1);
    });

    it("says that a recording goes on without the app, which the build allows for recordings and not for playback", () => {
        const [, audio] = appConfig.expo.plugins.find((plugin) => Array.isArray(plugin) && plugin[0] === "expo-audio") as [string, { enableBackgroundPlayback?: boolean; enableBackgroundRecording?: boolean }];

        expect(audio).toMatchObject({ enableBackgroundPlayback: false, enableBackgroundRecording: true });
        expect(microphoneWords[0]).toContain("goes on when you leave the app");
    });
});

describe("app.json share settings", () => {
    const [, options] = appConfig.expo.plugins.find((plugin) => Array.isArray(plugin) && plugin[0] === "expo-sharing") as [
        string,
        {
            android: { multipleShareMimeTypes: string[]; singleShareMimeTypes: string[] };
            ios: { activationRule: { supportsFileWithMaxCount?: number; supportsImageWithMaxCount?: number } };
        },
    ];

    it("offers the app for every document type the server takes, and for as many files as one message carries", () => {
        const { multipleShareMimeTypes, singleShareMimeTypes } = options.android;
        const documents = UPLOAD_ALLOWED_MIME.filter((type) => !type.startsWith("image/") && !type.startsWith("text/") && !type.endsWith("script"));

        expect(singleShareMimeTypes).toStrictEqual(expect.arrayContaining(["image/*", "text/*", ...documents]));
        expect(multipleShareMimeTypes).toStrictEqual(singleShareMimeTypes);
        expect(options.ios.activationRule).toMatchObject({ supportsFileWithMaxCount: MAX_ATTACHED_FILES, supportsImageWithMaxCount: MAX_ATTACHED_FILES });
    });
});
