import { act, render, screen } from "@testing-library/react";
import type { ComponentType, JSX } from "react";
import { Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { lazyShellChunk } from "./shell-chunk";

const Bridge = (): JSX.Element => <span>bridge mounted</span>;

/** A chunk fetch that rejects `failures` times, then resolves with the bridge. */
const flakyChunk = (failures: number): (() => Promise<{ default: ComponentType }>) => {
    let calls = 0;

    return vi.fn(async () => {
        calls += 1;

        if (calls <= failures) {
            throw new TypeError("Failed to fetch dynamically imported module");
        }

        return { default: Bridge };
    });
};

const renderShellChunk = (load: () => Promise<{ default: ComponentType }>): void => {
    const LazyBridge = lazyShellChunk(load, 3, 1);

    // No error boundary: a rejected chunk would reach the root and unmount the app.
    render(
        <div data-testid="app">
            <span>app content</span>
            <Suspense fallback={null}>
                <LazyBridge />
            </Suspense>
        </div>,
    );
};

/** The three retries wait 1, 2 and 4 ms here; inside act, React renders the factory's result. */
const exhaustRetries = async (): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
    });
    vi.useRealTimers();
};

afterEach(() => {
    vi.useRealTimers();
});

describe("a lazily loaded shell chunk", () => {
    it("renders nothing, and leaves the app mounted, when every load fails", async () => {
        vi.useFakeTimers();

        const load = flakyChunk(Infinity);

        renderShellChunk(load);

        await exhaustRetries();

        expect(load).toHaveBeenCalledTimes(4);
        expect(screen.getByText("app content")).toBeTruthy();
        expect(screen.getByTestId("app").childNodes).toHaveLength(1);
    });

    it("mounts the bridge when a load succeeds after two failures", async () => {
        const load = flakyChunk(2);

        renderShellChunk(load);

        expect(await screen.findByText("bridge mounted")).toBeTruthy();
        expect(load).toHaveBeenCalledTimes(3);
    });

    it("hands the loaded chunk the props it is rendered with", async () => {
        const Named = ({ name, reload }: { name: string; reload: string }): JSX.Element => <span>{`${name} ${reload}`}</span>;
        const Chunk = lazyShellChunk(async () => {
            return { default: Named };
        });

        render(
            <Suspense fallback={null}>
                <Chunk name="bridge" reload="kept" />
            </Suspense>,
        );

        expect(await screen.findByText("bridge kept")).toBeTruthy();
    });

    it("loads again once the window is back online, after every retry failed", async () => {
        vi.useFakeTimers();

        let online = false;
        const load = vi.fn(async (): Promise<{ default: ComponentType }> => {
            if (!online) {
                throw new TypeError("Failed to fetch dynamically imported module");
            }

            return { default: Bridge };
        });

        renderShellChunk(load);

        await exhaustRetries();

        expect(load).toHaveBeenCalledTimes(4);
        expect(screen.queryByText("bridge mounted")).toBeNull();
        expect(screen.getByTestId("app").childNodes).toHaveLength(1);

        online = true;
        act(() => {
            globalThis.dispatchEvent(new Event("online"));
        });

        expect(await screen.findByText("bridge mounted")).toBeTruthy();
        expect(load).toHaveBeenCalledTimes(5);
        expect(screen.getByText("app content")).toBeTruthy();
    });
});
