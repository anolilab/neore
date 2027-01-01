/** The shell's wake event reaches the page, and a shell from before it changes nothing. */
import { afterEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => {
    return {
        capabilities: [] as string[],
        listeners: [] as (() => void)[],
        offersEvent: true,
        unsubscribed: 0,
    };
});

vi.mock("./bridge", () => {
    return {
        getNative: () => {
            return {
                onWake: shell.offersEvent
                    ? (listener: () => void) => {
                          shell.listeners.push(listener);

                          return () => {
                              shell.unsubscribed += 1;
                          };
                      }
                    : undefined,
            };
        },
        hasNativeCapability: (capability: string) => shell.capabilities.includes(capability),
    };
});

const { onNativeWake } = await import("./shell-inbox");

describe(onNativeWake, () => {
    afterEach(() => {
        shell.capabilities = [];
        shell.listeners.length = 0;
        shell.offersEvent = true;
        shell.unsubscribed = 0;
    });

    it("calls the handler for each wake with nothing, and stops when unsubscribed", () => {
        shell.capabilities = ["wake"];

        const handler = vi.fn();
        const stop = onNativeWake(handler);

        shell.listeners[0]?.();
        shell.listeners[0]?.();
        expect(handler).toHaveBeenCalledTimes(2);

        stop();
        expect(shell.unsubscribed).toBe(1);
    });

    it("subscribes to nothing on a shell that does not advertise the event", () => {
        const stop = onNativeWake(vi.fn());

        expect(shell.listeners).toStrictEqual([]);
        expect(() => stop()).not.toThrow();
    });

    it("does not fail on a shell that advertises the event but lacks the method", () => {
        shell.capabilities = ["wake"];
        shell.offersEvent = false;

        expect(() => onNativeWake(vi.fn())()).not.toThrow();
    });
});
