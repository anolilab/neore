const encoder = new TextEncoder();

const digest = async (value: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));

/**
 * Whether `presented` is `expected`, in time that does not depend on where they differ: both are hashed to 32 bytes
 * first (so length cannot leak either), and every byte is compared. An empty expected secret admits nothing: a Worker
 * deployed without its secret refuses every call.
 */
export const secretMatches = async (presented: string | null, expected: string | undefined): Promise<boolean> => {
    if (expected === undefined || expected === "" || presented === null) {
        return false;
    }

    const [left, right] = await Promise.all([digest(presented), digest(expected)]);
    let difference = 0;

    for (const [index, element] of left.entries()) {
        difference |= (element as number) ^ (right[index] as number);
    }

    return difference === 0;
};
