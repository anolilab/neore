// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { Component, createElement, Suspense, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import retryableLazy from "./retryable-lazy";

interface BoundaryProperties {
    children: ReactNode;
    onRetry: () => void;
}

class Boundary extends Component<BoundaryProperties, { failed: boolean }> {
    static getDerivedStateFromError() {
        return { failed: true };
    }

    override state = { failed: false };

    override render() {
        const { children, onRetry } = this.props;
        const { failed } = this.state;

        if (failed) {
            return (
                <button
                    onClick={() => {
                        onRetry();
                        this.setState({ failed: false });
                    }}
                    type="button"
                >
                    Retry
                </button>
            );
        }

        return children;
    }
}

describe("retryableLazy", () => {
    it("loads the component again on retry after the first import failed", async () => {
        const user = userEvent.setup();

        vi.spyOn(console, "error").mockImplementation(() => {});

        const load = vi
            .fn<() => Promise<{ default: () => ReactNode }>>()
            .mockRejectedValueOnce(new Error("chunk failed"))
            .mockResolvedValue({ default: () => <p>Loaded card</p> });
        const cardFor = retryableLazy(load);

        const Harness = () => {
            const [attempt, setAttempt] = useState(0);

            return (
                <Boundary
                    onRetry={() => {
                        setAttempt((previous) => previous + 1);
                    }}
                >
                    <Suspense fallback={<p>Loading</p>}>{createElement(cardFor(attempt))}</Suspense>
                </Boundary>
            );
        };

        render(<Harness />);

        await user.click(await screen.findByRole("button", { name: "Retry" }));

        expect(await screen.findByText("Loaded card")).toBeTruthy();
        expect(load).toHaveBeenCalledTimes(2);
    });

    it("keeps no component of an earlier attempt, and drops one whose import failed", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});

        const load = vi
            .fn<() => Promise<{ default: () => ReactNode }>>()
            .mockRejectedValueOnce(new Error("chunk failed"))
            .mockResolvedValue({ default: () => <p>Loaded card</p> });
        const cardFor = retryableLazy(load);

        const first = cardFor(0);

        expect(cardFor(0)).toBe(first);
        expect(cardFor(1)).not.toBe(first);
        // Attempt zero was evicted by attempt one: asking for it again is a new component, not a remembered one.
        expect(cardFor(0)).not.toBe(first);

        // A modal that is closed and opened again starts at attempt zero: the failed import must not be waiting there.
        const view = render(
            <Boundary onRetry={() => {}}>
                <Suspense fallback={<p>Loading</p>}>{createElement(cardFor(5))}</Suspense>
            </Boundary>,
        );

        await screen.findByRole("button", { name: "Retry" });
        view.unmount();

        render(
            <Boundary onRetry={() => {}}>
                <Suspense fallback={<p>Loading</p>}>{createElement(cardFor(5))}</Suspense>
            </Boundary>,
        );

        expect(await screen.findByText("Loaded card")).toBeTruthy();
    });
});
