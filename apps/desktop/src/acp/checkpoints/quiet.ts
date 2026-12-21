/** The result of `work`, or `undefined` when it throws: for a step whose failure is a value here (a file that vanished, a ref that is not there). */
export const orUndefined = async <Result>(work: () => Promise<Result>): Promise<Result | undefined> => {
    try {
        return await work();
    } catch {
        return undefined;
    }
};
