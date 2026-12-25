/** An analytics choice made in this sign-in reaches the server, once; of an older one only a refusal does. */
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import MeasurementConsentRecord from "./measurement-consent-record";

const SIGNED_IN_AT = Date.parse("2026-12-24T10:00:00Z");

const state = vi.hoisted(() => {
    return {
        choice: null as { categories: { measurement?: { confirmedAt: number; value: boolean } } } | null,
        mutate: vi.fn((_input: unknown, _options: { onSuccess: () => void }) => undefined),
        session: null as null | { session: { createdAt: Date }; user: { id: string; isAnonymous?: boolean } },
    };
});

vi.mock("@c15t/react", () => {
    return { useExplicitChoice: () => state.choice };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutate: state.mutate };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: state.session };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { gdpr: { consent: { setMeasurementConsent: { mutationOptions: () => undefined } } } };
        },
    };
});

const chose = (value: boolean, confirmedAt: number) => {
    return { categories: { measurement: { confirmedAt, value } } };
};

describe("the measurement consent record", () => {
    beforeEach(() => {
        globalThis.localStorage.clear();
        state.mutate.mockClear();
        state.session = { session: { createdAt: new Date(SIGNED_IN_AT) }, user: { id: "u1" } };
        state.choice = chose(true, SIGNED_IN_AT + 1);
    });

    it("sends a choice made while signed in, and not again on the next page once it arrived", () => {
        const { unmount } = render(<MeasurementConsentRecord />);

        expect(state.mutate).toHaveBeenCalledExactlyOnceWith({ decidedAt: SIGNED_IN_AT + 1, granted: true }, expect.anything());

        unmount();
        render(<MeasurementConsentRecord />);

        // Not confirmed by the server yet: it is sent again.
        expect(state.mutate).toHaveBeenCalledTimes(2);

        state.mutate.mock.calls[1]?.[1].onSuccess();
        render(<MeasurementConsentRecord />);

        expect(state.mutate).toHaveBeenCalledTimes(2);
    });

    it("sends a withdrawal", () => {
        state.choice = chose(false, SIGNED_IN_AT + 5);
        render(<MeasurementConsentRecord />);

        expect(state.mutate).toHaveBeenCalledExactlyOnceWith({ decidedAt: SIGNED_IN_AT + 5, granted: false }, expect.anything());
    });

    it("sends a withdrawal made while signed out at the next sign-in", () => {
        state.choice = chose(false, SIGNED_IN_AT - 1);
        render(<MeasurementConsentRecord />);

        expect(state.mutate).toHaveBeenCalledExactlyOnceWith({ decidedAt: SIGNED_IN_AT - 1, granted: false }, expect.anything());
    });

    it("sends a choice once for each account that signs in", () => {
        state.choice = chose(false, SIGNED_IN_AT + 1);

        const { rerender } = render(<MeasurementConsentRecord />);

        state.mutate.mock.calls[0]?.[1].onSuccess();
        state.session = null;
        rerender(<MeasurementConsentRecord />);
        state.session = { session: { createdAt: new Date(SIGNED_IN_AT + 10) }, user: { id: "u2" } };
        rerender(<MeasurementConsentRecord />);

        expect(state.mutate).toHaveBeenCalledTimes(2);
    });

    it.each([
        ["a yes found in the browser at sign-in", { choice: chose(true, SIGNED_IN_AT - 1) }],
        ["no choice at all", { choice: null }],
        ["a guest's", { session: { session: { createdAt: new Date(SIGNED_IN_AT) }, user: { id: "g1", isAnonymous: true } } }],
        ["a signed-out visitor's", { session: null }],
    ])("does not send %s", (_name, arranged) => {
        Object.assign(state, arranged);
        render(<MeasurementConsentRecord />);

        expect(state.mutate).not.toHaveBeenCalled();
    });
});
