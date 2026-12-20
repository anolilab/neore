/** The variables of `source` named in `names` that are set: what a child process is given besides its own. */
export const pickEnv = (names: ReadonlyArray<string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> => {
    const picked: Record<string, string> = {};

    for (const name of names) {
        const value = source[name];

        if (value !== undefined) {
            picked[name] = value;
        }
    }

    return picked;
};
