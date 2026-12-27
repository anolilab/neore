/** The stored language of the app and of mails: written once per sign-in when it is missing or differs, never for a guest, never on every page load. */
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AppLanguageSync from "./app-language-sync";

const state = vi.hoisted(() => {
    return {
        isAnonymous: false,
        isReady: true,
        locale: "de",
        mutate: vi.fn(),
        sessionId: "session-1" as string | undefined,
        settings: undefined as { appLanguage?: string } | undefined,
    };
});

vi.mock("@lingui/react", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: state.locale } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return {
                data: state.sessionId === undefined ? null : { session: { id: state.sessionId }, user: { id: "user-a", isAnonymous: state.isAnonymous } },
            };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: state.settings };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => state.isReady };
});
vi.mock("../hooks/use-set-app-language", () => {
    return {
        useSetAppLanguage: () => {
            return { mutate: state.mutate };
        },
    };
});

beforeEach(() => {
    state.isAnonymous = false;
    state.isReady = true;
    state.locale = "de";
    state.sessionId = "session-1";
    state.settings = {};
});

afterEach(() => {
    localStorage.clear();
    state.mutate.mockReset();
});

describe("app language sync", () => {
    it("writes the language the app is shown in when none is stored", () => {
        render(<AppLanguageSync />);

        expect(state.mutate).toHaveBeenCalledExactlyOnceWith({ language: "de" });
    });

    it("writes it when the stored one differs", () => {
        state.sessionId = "session-2";
        state.settings = { appLanguage: "fr" };
        render(<AppLanguageSync />);

        expect(state.mutate).toHaveBeenCalledExactlyOnceWith({ language: "de" });
    });

    it("writes nothing when it is already the stored one", () => {
        state.sessionId = "session-3";
        state.settings = { appLanguage: "de" };
        render(<AppLanguageSync />);

        expect(state.mutate).not.toHaveBeenCalled();
    });

    it("writes once per sign-in, not on every mount or re-render", () => {
        state.sessionId = "session-4";

        const { rerender } = render(<AppLanguageSync />);

        rerender(<AppLanguageSync />);
        render(<AppLanguageSync />);

        expect(state.mutate).toHaveBeenCalledOnce();
    });

    it("does not write again after a reload, so two devices in different languages do not take turns", async () => {
        state.sessionId = "session-9";
        render(<AppLanguageSync />);
        vi.resetModules();

        const { default: Reloaded } = await import("./app-language-sync");

        state.settings = { appLanguage: "fr" };
        render(<Reloaded />);

        expect(state.mutate).toHaveBeenCalledOnce();
    });

    it("waits for the settings the app has already loaded, instead of asking for them", () => {
        state.sessionId = "session-5";
        state.settings = undefined;
        render(<AppLanguageSync />);

        expect(state.mutate).not.toHaveBeenCalled();
    });

    it("does not start before first paint has settled", () => {
        state.sessionId = "session-6";
        state.isReady = false;
        render(<AppLanguageSync />);

        expect(state.mutate).not.toHaveBeenCalled();
    });

    it("writes nothing for a guest or a visitor who is not signed in", () => {
        state.sessionId = "session-7";
        state.isAnonymous = true;
        render(<AppLanguageSync />);
        state.isAnonymous = false;
        state.sessionId = undefined;
        render(<AppLanguageSync />);

        expect(state.mutate).not.toHaveBeenCalled();
    });

    it("writes nothing for a language the backend does not take", () => {
        state.sessionId = "session-8";
        state.locale = "ru";
        render(<AppLanguageSync />);

        expect(state.mutate).not.toHaveBeenCalled();
    });
});
