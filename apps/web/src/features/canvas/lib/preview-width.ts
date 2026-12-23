/**
 * How wide the page inside the live preview is, apart from how wide the panel or the chat is: `fit` fills the panel, the others
 * give the page a fixed viewport (the preview area scrolls sideways when the panel is narrower). Remembered per viewer.
 */

export const PREVIEW_WIDTHS = { desktop: 1280, fit: undefined, phone: 390, tablet: 768 } as const;

export type PreviewWidth = keyof typeof PREVIEW_WIDTHS;

const STORAGE_KEY = "canvas-preview-width";

export const isPreviewWidth = (value: unknown): value is PreviewWidth => typeof value === "string" && Object.hasOwn(PREVIEW_WIDTHS, value);

export const readPreviewWidth = (): PreviewWidth => {
    try {
        const stored = globalThis.localStorage.getItem(STORAGE_KEY);

        return isPreviewWidth(stored) ? stored : "fit";
    } catch {
        // Storage blocked (private window): the setting lasts as long as the preview.
        return "fit";
    }
};

export const writePreviewWidth = (width: PreviewWidth): void => {
    try {
        globalThis.localStorage.setItem(STORAGE_KEY, width);
    } catch {
        // See `readPreviewWidth`.
    }
};
