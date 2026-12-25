import { containsSecret } from "@neore/ai/utils/secret-redaction";

/** What is read of a text at once. The detector takes most of a second for a megabyte, and this runs in the app's main process. */
const SLICE = 32 * 1024;
/** How much of the slice before is read again, so a label and its value are never split between two. */
const OVERLAP = 2 * 1024;
/** Git's own rule for a binary file: a NUL in its first bytes. */
const BINARY_LOOK = 8000;

/** The readable pieces of a binary file, as `strings` finds them: plain characters in a row, or the same with a zero after each (UTF-16). */
const READABLE = /[\t\n\r\u{20}-\u{7E}]{8,}|(?:[\t\n\r\u{20}-\u{7E}]\0){8,}/gu;

/** The bytes as text, and once more as two-byte text when they begin with a mark that says so: a mark is anybody's to write, so both readings count. */
const textsOf = (content: Buffer): string[] => {
    const plain = content.subarray(0, BINARY_LOOK).includes(0)
        ? Array.from(content.toString("latin1").matchAll(READABLE), ([piece]) => piece.replaceAll("\0", "")).join("\n")
        : content.toString("utf8");

    if (content[0] === 0xff && content[1] === 0xfe) {
        return [plain, new TextDecoder("utf-16le").decode(content)];
    }

    return content[0] === 0xfe && content[1] === 0xff ? [plain, new TextDecoder("utf-16be").decode(content)] : [plain];
};

const holdsSecret = async (text: string, check: () => void): Promise<boolean> => {
    for (let start = 0; start < text.length; start += SLICE - OVERLAP) {
        check();

        if (containsSecret(text.slice(start, start + SLICE))) {
            return true;
        }

        // eslint-disable-next-line no-await-in-loop -- the pause is the point
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    }

    return false;
};

/**
 * Whether the shared detector finds a secret in this content; of a binary file, in the text it holds as it is (not in what is packed). In slices, with a
 * pause after each for the app's own work, and `check` (which throws) before each, so a call that must end does.
 */
export const looksSecret = async (content: Buffer, check: () => void): Promise<boolean> => {
    const texts = textsOf(content);

    for (const text of texts) {
        // eslint-disable-next-line no-await-in-loop -- the second reading is rare
        if (await holdsSecret(text, check)) {
            return true;
        }
    }

    return false;
};
