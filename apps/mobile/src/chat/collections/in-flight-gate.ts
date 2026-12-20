/**
 * One call at a time. `enter` answers at the moment of a press, not as of the last render, so two quick presses cannot both go through.
 * A closure rather than a ref: it is read in event handlers only, which the React Compiler cannot tell from a read during render.
 */
export const createInFlightGate = () => {
    let isInFlight = false;

    return {
        /** False when a call is already out. */
        enter: (): boolean => {
            if (isInFlight) {
                return false;
            }

            isInFlight = true;

            return true;
        },
        leave: (): void => {
            isInFlight = false;
        },
    };
};
