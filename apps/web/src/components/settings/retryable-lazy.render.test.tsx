// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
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

        fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

        expect(await screen.findByText("Loaded card")).toBeTruthy();
        expect(load).toHaveBeenCalledTimes(2);
    });
});
