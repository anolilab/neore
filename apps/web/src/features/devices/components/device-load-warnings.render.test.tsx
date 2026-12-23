import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import DeviceLoadWarnings from "./device-load-warnings";

const LOW_MEMORY = /low on memory/u;
const LOW_DISK = /low on disk space/u;

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => String.raw({ raw: strings }) };
        },
    };
});

const device = (id: string, over: { lastSeenAt?: number; reportedAt?: number } = {}) => {
    return {
        _id: id,
        lastSeenAt: over.lastSeenAt ?? Date.now(),
        load: { highCpu: false, lowDisk: true, lowMemory: true, reportedAt: over.reportedAt ?? Date.now() },
    };
};

describe("a computer's load warnings", () => {
    it("shows nothing for an offline computer, a stale report or none", () => {
        const hourAgo = Date.now() - 60 * 60_000;

        render(
            <>
                <DeviceLoadWarnings device={device("offline", { lastSeenAt: hourAgo })} restorable />
                <DeviceLoadWarnings device={device("stale", { reportedAt: hourAgo })} restorable />
                <DeviceLoadWarnings device={{ _id: "older-build", lastSeenAt: Date.now() }} restorable />
            </>,
        );

        expect(screen.queryByRole("status")).toBeNull();
    });

    it("hides one warning of one computer and can bring it back", () => {
        render(<DeviceLoadWarnings device={device("laptop")} restorable />);

        fireEvent.click(screen.getAllByRole("button", { name: "Hide" })[0]!);

        expect(screen.queryByText(LOW_MEMORY)).toBeNull();
        expect(screen.getByText(LOW_DISK)).toBeDefined();
        expect(JSON.parse(localStorage.getItem("neore.hidden-load-warnings") ?? "[]")).toStrictEqual(["laptop:lowMemory"]);

        fireEvent.click(screen.getByRole("button", { name: "Show hidden warnings" }));

        expect(screen.getByText(LOW_MEMORY)).toBeDefined();
    });

    it("takes over a choice made in another window", () => {
        render(<DeviceLoadWarnings device={device("desk")} restorable />);

        localStorage.setItem("neore.hidden-load-warnings", JSON.stringify(["desk:lowDisk"]));
        act(() => {
            globalThis.dispatchEvent(new StorageEvent("storage", { key: "neore.hidden-load-warnings" }));
        });

        expect(screen.queryByText(LOW_DISK)).toBeNull();
        expect(screen.getByText(LOW_MEMORY)).toBeDefined();
    });

    it("takes over a choice made while no warning was on screen", () => {
        render(<DeviceLoadWarnings device={device("tower")} restorable />).unmount();

        localStorage.setItem("neore.hidden-load-warnings", JSON.stringify(["tower:lowDisk"]));
        globalThis.dispatchEvent(new StorageEvent("storage", { key: "neore.hidden-load-warnings" }));
        render(<DeviceLoadWarnings device={device("tower")} restorable />);

        expect(screen.queryByText(LOW_DISK)).toBeNull();
    });
});
