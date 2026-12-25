import type { SharePayload } from "expo-sharing";

/**
 * The words of a share: its text and links, one per line. An app often shares a link both inside its text and as a link, so a
 * link the text already holds is left out. `undefined` when the share holds neither.
 */
export const sharedTextOf = (payloads: ReadonlyArray<Pick<SharePayload, "shareType" | "value">>): string | undefined => {
    const valuesOf = (type: SharePayload["shareType"]): string[] =>
        payloads.filter(({ shareType, value }) => shareType === type && value.trim() !== "").map(({ value }) => value.trim());
    const texts = valuesOf("text");
    const links = valuesOf("url").filter((link) => texts.every((text) => !text.includes(link)));
    const text = [...texts, ...links].join("\n");

    return text === "" ? undefined : text;
};
