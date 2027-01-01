/**
 * The speech models the desktop can download, pinned. The checksum ships in the build and is never
 * fetched: a model is used only if its bytes hash to the value here (desktop-dictation.md §3, §5).
 * The pins are in `whisper-models.json`, which the benchmark (`tools/dictation-bench`) downloads the same files by.
 */
import whisperModels from "./whisper-models.json" with { type: "json" };

export interface ModelSpec {
    /** Exact size in bytes; a download that passes it is aborted. */
    bytes: number;
    /** The file name under the model folder. */
    file: string;
    id: string;
    /** For a person: "Large v3 turbo (quantised)". */
    label: string;
    sha256: string;
    url: string;
    /** The upstream repository revision the URL and checksum were taken at. */
    version: string;
}

const whisperModel = (id: keyof typeof whisperModels.models, label: string): ModelSpec => {
    const pin = whisperModels.models[id];

    return {
        ...pin,
        id,
        label,
        // One commit of the repository, so `main` moving cannot change what is fetched.
        url: `${whisperModels.repository}/resolve/${whisperModels.revision}/${pin.file}`,
        version: whisperModels.revision,
    };
};

export const LARGE_V3_TURBO_Q5: ModelSpec = whisperModel("large-v3-turbo-q5_0", "Large v3 turbo (quantised)");

export const SMALL: ModelSpec = whisperModel("small", "Small");

/**
 * Where on-device dictation is offered: the platforms whose speech helper is built, packaged and tested in CI (S2 to S4).
 * Anywhere else settings says so and dictation stays off, whatever else is on the machine. A platform joins when its default model
 * is inside the speed budget in desktop-dictation.md (S4): Windows on ARM did once the clang-cl build measured 0.64 times the clip.
 */
const SUPPORTED = new Set(["darwin-arm64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);

const UNSUPPORTED_REASONS: Record<string, string> = {
    "darwin-x64": "On-device dictation is not available on Intel Macs yet.",
};

/** Why this platform is not offered on-device dictation, or `undefined` where it is. */
export const unsupportedReason = (platform: NodeJS.Platform, arch: string): string | undefined =>
    SUPPORTED.has(`${platform}-${arch}`) ? undefined : UNSUPPORTED_REASONS[`${platform}-${arch}`] ?? "On-device dictation is not available on this system.";

/** One model as settings offers it on this machine. */
export interface OfferedModel {
    isDefault: boolean;
    /** What a person should know before choosing it; shown beside the choice. */
    note: string;
    spec: ModelSpec;
}

/**
 * Apple Silicon runs the large model on the GPU in seconds, so it is the default there and the only choice that matters.
 * Every other machine runs the CPU: small is the default (about 7 s for a 10 s clip on four cores), and the large model
 * is offered as the slower, more accurate one (Appendix A).
 */
export const offeredModels = (platform: NodeJS.Platform, arch: string): OfferedModel[] =>
    platform === "darwin" && arch === "arm64"
        ? [
            { isDefault: true, note: "Fast and accurate in all supported languages on this Mac.", spec: LARGE_V3_TURBO_Q5 },
            { isDefault: false, note: "Smaller and faster to download, but weaker on Chinese and Italian.", spec: SMALL },
        ]
        : [
            { isDefault: true, note: "Weaker on Chinese and Italian.", spec: SMALL },
            { isDefault: false, note: "More accurate, but several times slower on a computer without a supported GPU.", spec: LARGE_V3_TURBO_Q5 },
        ];

/** The model to use: the chosen one when this machine offers it, otherwise the machine's default. */
export const resolveModel = (chosen: string | undefined, platform: NodeJS.Platform, arch: string): ModelSpec => {
    const offered = offeredModels(platform, arch);

    return (offered.find(({ spec }) => spec.id === chosen) ?? offered.find(({ isDefault }) => isDefault) ?? offered[0]).spec;
};
