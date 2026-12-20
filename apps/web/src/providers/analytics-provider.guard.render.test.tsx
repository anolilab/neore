// @vitest-environment jsdom

/**
 * `PostHogBearerPageGuard` tightens on the location the router is moving TO, before it loads anything (`onBeforeNavigate`), so a running
 * recording stops before the snapshot's text is rendered, and loosens only once the new page is rendered (`onRendered`): at
 * `onBeforeNavigate` the snapshot is still on screen, and a recorder started then would take a full snapshot of it. What it does to the
 * live client's options is covered by `lib/analytics/posthog-bearer-guard.test.ts`.
 */
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => {
    const listeners = new Map<string, (event: unknown) => void>();

    return {
        listeners,
        subscribe: vi.fn((type: string, listener: (event: unknown) => void) => {
            listeners.set(type, listener);

            return () => listeners.delete(type);
        }),
    };
});
const client = vi.hoisted(() => {
    return { __loaded: true, config: {} as Record<string, unknown>, set_config: vi.fn() };
});

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        useRouter: () => {
            return { subscribe: router.subscribe };
        },
    };
});
vi.mock("@/lib/analytics/posthog-client", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/analytics/posthog-client")>()), getPostHog: () => client };
});

const { PostHogBearerPageGuard } = await import("./analytics-provider");

const move = (event: "onBeforeNavigate" | "onRendered", pathname: string, searchString = "") =>
    router.listeners.get(event)?.({ toLocation: { pathname, searchStr: searchString } });

afterEach(() => {
    vi.clearAllMocks();
    client.config = {};
});

describe("PostHogBearerPageGuard", () => {
    it("switches the recorder off before the move to a snapshot link, and puts back only once the next page is rendered", () => {
        render(<PostHogBearerPageGuard />);

        expect(router.subscribe).toHaveBeenCalledWith("onBeforeNavigate", expect.any(Function));
        expect(router.subscribe).toHaveBeenCalledWith("onRendered", expect.any(Function));

        move("onBeforeNavigate", "/snapshot/abc");

        expect(client.set_config).toHaveBeenCalledWith(expect.objectContaining({ disable_session_recording: true }));

        client.config = { disable_session_recording: true };
        client.set_config.mockClear();
        // The snapshot is still on screen when the router starts moving off it: nothing is lifted yet.
        move("onBeforeNavigate", "/chat");
        expect(client.set_config).not.toHaveBeenCalled();

        move("onRendered", "/chat");
        expect(client.set_config).toHaveBeenCalledTimes(1);
    });

    it("reads a sign-in page's destination, and stops listening when it unmounts", () => {
        const view = render(<PostHogBearerPageGuard />);

        move("onBeforeNavigate", "/auth/sign-in", `?redirectTo=${encodeURIComponent("/snapshot/abc")}`);
        expect(client.set_config).toHaveBeenCalledWith(expect.objectContaining({ disable_surveys: true }));

        view.unmount();
        expect(router.listeners.has("onBeforeNavigate")).toBe(false);
        expect(router.listeners.has("onRendered")).toBe(false);
    });
});
