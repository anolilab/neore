import toonEncodeOutput from "./toon-encode";

/** The fields of a tool's result that hold a screenshot: as the tool took it, or moved to storage (`agent/tool-output-media.ts`). */
export interface ScreenshotFields {
    screenshot?: string;
    screenshotFormat?: string;
    screenshotUrl?: unknown;
}

/** A screenshot reference signed for the run (`agent/stored-media.ts`); an unsigned one is an empty string. */
const SIGNED_URL = /^https?:\/\//u;

/** A result with a screenshot as the model gets it: the picture, then the rest as text. `undefined` when it holds none. */
export const screenshotModelOutput = (output: ScreenshotFields) => {
    // For screenshots, return as image content part
    if (output.screenshot && output.screenshotFormat) {
        const { screenshot, screenshotFormat, ...rest } = output;

        return {
            type: "content" as const,
            value: [
                { data: screenshot, mediaType: `image/${screenshotFormat}` as `image/${string}`, type: "image-data" as const },
                { text: toonEncodeOutput(rest).value, type: "text" as const },
            ],
        };
    }

    // A saved result's screenshot moved to storage (`agent/tool-output-media.ts`, the only writer of `screenshotUrl`),
    // signed for the run only when the row's owner owns it (`agent/stored-media.ts`): the model sees it as an image.
    const { screenshotUrl, ...unsigned } = output;

    if (typeof screenshotUrl === "string" && SIGNED_URL.test(screenshotUrl)) {
        return {
            type: "content" as const,
            value: [
                { type: "image-url" as const, url: screenshotUrl },
                { text: toonEncodeOutput(unsigned).value, type: "text" as const },
            ],
        };
    }

    return undefined;
};
