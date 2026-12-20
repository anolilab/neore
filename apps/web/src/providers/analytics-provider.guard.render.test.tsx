// @vitest-environment jsdom

/**
 * `PostHogBearerPageGuard` reads the location the router is moving TO, before it loads anything (`onBeforeNavigate`), so a running
 * recording stops before the snapshot's text is rendered; the live client's options are what `posthog-bearer-guard.test.ts` covers.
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
    return { config: {} as Record<string, unknown>, __loaded: true, set_config: vi.fn() };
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

const navigate = (pathname: string, searchString = "") => router.listeners.get("onBeforeNavigate")?.({ toLocation: { pathname, searchStr: searchString } });

afterEach(() => {
    vi.clearAllMocks();
    client.config = {};
});

describe("PostHogBearerPageGuard", () => {
    it("switches the recorder off before the move to a snapshot link, and on the way back puts back what it switched", () => {
        render(<PostHogBearerPageGuard />);

        expect(router.subscribe).toHaveBeenCalledWith("onBeforeNavigate", expect.any(Function));

        navigate("/snapshot/abc");

        expect(client.set_config).toHaveBeenCalledWith(expect.objectContaining({ disable_session_recording: true }));

        client.config = { disable_session_recording: true };
        client.set_config.mockClear();
        navigate("/chat");

        expect(client.set_config).toHaveBeenCalledTimes(1);
    });

    it("reads a sign-in page's destination, and stops listening when it unmounts", () => {
        const view = render(<PostHogBearerPageGuard />);

        navigate("/auth/sign-in", `?redirectTo=${encodeURIComponent("/snapshot/abc")}`);
        expect(client.set_config).toHaveBeenCalledWith(expect.objectContaining({ disable_surveys: true }));

        view.unmount();
        expect(router.listeners.has("onBeforeNavigate")).toBe(false);
    });
});
