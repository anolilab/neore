/**
 * A short fingerprint of `text`: FNV-1a over its code points, with its length. Synchronous and stable across isolates;
 * for noticing that text changed (a revision token), not a security measure.
 */
export const fingerprint = (text: string): string => {
    let hash = 0x81_1c_9d_c5;

    for (let index = 0; index < text.length; index += 1) {
        hash = Math.imul(hash ^ (text.codePointAt(index) ?? 0), 0x01_00_01_93) >>> 0;
    }

    return `${text.length.toString(36)}-${hash.toString(36)}`;
};
