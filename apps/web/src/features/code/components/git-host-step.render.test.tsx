// @vitest-environment jsdom

/** The Git host row of the Code setup list: a failed check offers Retry, and each failure is said again. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => {
    return {
        current: { data: undefined as { connected: boolean } | undefined, errorUpdateCount: 0, isError: false, isFetching: false },
    };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@/features/develop/lib/use-develop", () => {
    return {
        useDevelopHost: () => {
            return { ...host.current, refetch: async () => {} };
        },
    };
});

vi.mock("@/components/settings/settings-link", () => {
    return { default: ({ children }: { children: unknown }) => <a href="#connectors">{children as string}</a> };
});

const { default: GitHostStep } = await import("./git-host-step");

const RETRY = /Retry/u;

describe("GitHostStep", () => {
    afterEach(() => {
        cleanup();
    });

    it("says each failed check again: a retry that fails once more mounts a new alert", () => {
        host.current = { data: undefined, errorUpdateCount: 1, isError: true, isFetching: false };

        const { rerender } = render(<GitHostStep />);
        const first = screen.getByRole("alert");

        expect(first.textContent).toBe("Connect a Git host could not be checked.");

        // Retry: the query keeps isError while it fetches. The row says it is checking, and the alert is gone until it answers.
        host.current = { ...host.current, isFetching: true };
        rerender(<GitHostStep />);

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText("(Checking)")).toBeTruthy();
        expect((screen.getByRole("button", { name: RETRY }) as HTMLButtonElement).disabled).toBe(true);

        host.current = { ...host.current, errorUpdateCount: 2, isFetching: false };
        rerender(<GitHostStep />);

        const second = screen.getByRole("alert");

        expect(second).not.toBe(first);
        expect(screen.getByText("(Could not check)")).toBeTruthy();
    });
});
