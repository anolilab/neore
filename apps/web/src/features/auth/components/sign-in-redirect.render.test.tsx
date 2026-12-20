/**
 * `<SignInRedirect>`: a signed-out visitor is sent to sign-in with the page they
 * were on, query and hash included, encoded as `redirectTo`.
 */

import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return { navigate: vi.fn() };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => harness.navigate,
    };
});

const { default: SignInRedirect } = await import("./sign-in-redirect");
const { redactPromptFromEvent } = await import("@/lib/analytics/redact-prompt");
const { bearerReferrerMeta, isBearerPage, redirectsToSnapshot, snapshotTokensOf } = await import("@/lib/snapshot-link");

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe("SignInRedirect", () => {
    it("sends the visitor to sign-in, replacing this entry, with the page's path, query and hash as redirectTo", async () => {
        vi.stubGlobal("location", { hash: "#latest", pathname: "/chat/abc", search: "?model=gpt&x=1" });

        render(<SignInRedirect>Loading</SignInRedirect>);

        await waitFor(() => {
            expect(harness.navigate).toHaveBeenCalledTimes(1);
        });
        expect(harness.navigate).toHaveBeenCalledWith({
            href: `/auth/sign-in?redirectTo=${encodeURIComponent("/chat/abc?model=gpt&x=1#latest")}`,
            replace: true,
        });
    });

    // No route mounts `SignInRedirect` on a snapshot link today (the snapshot route never redirects), so this holds the contract for the day one does:
    // the address the component builds from a snapshot path is one the bearer-page checks recognise and the event redaction covers.
    it("builds a sign-in address for a snapshot path that the bearer-page checks recognise and the event redaction covers", async () => {
        const token = "34".repeat(32);

        vi.stubGlobal("location", { hash: "", pathname: `/snapshot/${token}`, search: "" });

        render(<SignInRedirect>Loading</SignInRedirect>);

        await waitFor(() => {
            expect(harness.navigate).toHaveBeenCalledTimes(1);
        });

        const { href } = harness.navigate.mock.calls[0]![0] as { href: string };
        const { pathname, search } = new URL(href, "https://app.example");

        expect(pathname).toBe("/auth/sign-in");
        expect(redirectsToSnapshot(search)).toBe(true);
        expect(snapshotTokensOf(search)).toContain(token);
        expect(isBearerPage(pathname, search)).toBe(true);
        expect(bearerReferrerMeta(search)).toStrictEqual([{ content: "no-referrer", name: "referrer" }]);
        expect(
            JSON.stringify(redactPromptFromEvent({ event: "$pageview", properties: { $current_url: `https://app.example${href}` }, uuid: "event" } as never)),
        ).not.toContain(token);
    });

    it("keeps the loading state on screen until the navigation lands", async () => {
        vi.stubGlobal("location", { hash: "", pathname: "/dashboard", search: "" });

        render(<SignInRedirect>Loading</SignInRedirect>);

        expect(screen.getByText("Loading")).toBeTruthy();
        await waitFor(() => {
            expect(harness.navigate).toHaveBeenCalled();
        });
    });
});
