import userEvent from "@testing-library/user-event";
import { afterEach, vi } from "vitest";

// Undoes the stub below after each test of a file that imports this one, so it never reaches a test that did not ask for it.
afterEach(() => {
    Reflect.deleteProperty(globalThis, "jest");
});

/**
 * A user-event for a test that fakes the clock and reads it to the millisecond (a debounce, a deadline, an interval).
 *
 * Testing Library waits a tick after each user-event call, on a timer that is faked too, and only knows how to move jest's clock:
 * the `jest` stub tells it how to move vitest's, by the 0 ms it waits. `delay: null` skips user-event's own wait between its steps.
 * Neither moves the clock further, which `vi.useFakeTimers({ shouldAdvanceTime: true })` would, so the clock stays exact.
 */
export const exactClockUser = () => {
    vi.stubGlobal("jest", { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });

    return userEvent.setup({ delay: null });
};
