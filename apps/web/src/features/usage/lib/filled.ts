/** An array of `count` copies of `value`. */
export const filled = <T>(count: number, value: T): T[] => {
    const values: T[] = [];

    for (let index = 0; index < count; index += 1) {
        values.push(value);
    }

    return values;
};
