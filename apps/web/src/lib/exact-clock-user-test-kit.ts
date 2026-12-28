import userEvent from "@testing-library/user-event";
import { onTestFinished, vi } from "vitest";

/**
 * A user-event for a test that fakes the clock and reads it to the millisecond (a debounce, a deadline, an interval).
 *
 * Testing Library waits a tick after each user-event call, on a timer that is faked too, and only knows how to move jest's clock:
 * the `jest` stub tells it how to move vitest's, by the 0 ms it waits. `delay: null` skips user-event's own wait between its steps.
 * Neither moves the clock further, which `vi.useFakeTimers({ shouldAdvanceTime: true })` would, so the clock stays exact.
 *
 * Call it inside a running test (or a helper one calls): the stub is removed when that test finishes, so it never reaches a test that
 * did not ask for it. Calling it again in the same test is fine.
 */
export const exactClockUser = () => {
    vi.stubGlobal("jest", { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
    onTestFinished(() => {
        Reflect.deleteProperty(globalThis, "jest");
    });

    return userEvent.setup({ delay: null });
};
