/** A clicked notification's path reaches the page, including a click made before the page listened. */
import { describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => {
    return {
        held: undefined as string | undefined,
        notify: undefined as (() => void) | undefined,
    };
});

vi.mock("./bridge", () => {
    return {
        getNative: () => {
            return {
                onNavigate: (listener: () => void) => {
                    shell.notify = listener;

                    return () => {};
                },
                takePendingNavigate: async () => {
                    const path = shell.held;

                    shell.held = undefined;

                    return path;
                },
            };
        },
        hasNativeCapability: () => true,
    };
});

const { onNativeNavigate } = await import("./shell-inbox");

describe(onNativeNavigate, () => {
    it("hands over a path the shell held before the page listened, then each later click", async () => {
        const handler = vi.fn();

        shell.held = "/chat/early";

        const stop = onNativeNavigate(handler);

        await vi.waitFor(() => {
            expect(handler).toHaveBeenCalledWith("/chat/early");
        });

        shell.held = "/chat/later";
        shell.notify?.();

        await vi.waitFor(() => {
            expect(handler).toHaveBeenCalledWith("/chat/later");
        });

        stop();
    });

    it.each(["//evil.example", "https://evil.example", ["java", "script:alert(1)"].join(""), ""])("drops %s even if the shell sent it", async (value) => {
        const handler = vi.fn();

        shell.held = value;

        const stop = onNativeNavigate(handler);

        await new Promise((resolve) => {
            setTimeout(resolve, 10);
        });

        expect(handler).not.toHaveBeenCalled();

        stop();
    });
});
