/**
 * Copies text that is still being fetched. Safari writes to the clipboard only inside the click, so the write starts now and
 * carries the promise; a browser without `ClipboardItem` waits for the text and writes it then.
 * Rejects when the text does, and nothing is copied.
 */
export const copyTextWhenReady = async (text: Promise<string>): Promise<void> => {
    if (typeof ClipboardItem === "undefined" || typeof navigator.clipboard.write !== "function") {
        await navigator.clipboard.writeText(await text);

        return;
    }

    const blob = text.then((value) => new Blob([value], { type: "text/plain" }));

    // The write reports a failed text as its own error; awaiting both keeps the text's own error, which says why.
    await Promise.all([blob, navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })])]);
};
