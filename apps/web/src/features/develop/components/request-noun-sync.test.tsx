import { render, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useRequestWords } from "../lib/use-request-noun";
import RequestNounSync from "./request-noun-sync";

const server = vi.hoisted(() => {
    return { requestNoun: undefined as string | undefined, userId: "u1" as string | undefined };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});

vi.mock("@/lib/auth/client", () => {
    return {
        authClient: {
            useSession: () => {
                return { data: server.userId === undefined ? null : { user: { id: server.userId } } };
            },
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { auth: { functions: { getUserSettings: { queryOptions: (args: unknown) => args } } } };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useQuery: () => {
            return { data: { requestNoun: server.requestNoun } };
        },
    };
});

const spoken = (ofHost?: "merge request" | "pull request"): string => renderHook(() => useRequestWords(ofHost)).result.current.requestNoun;

describe("the word for a change on a Git host", () => {
    it("is the host's own until the person chooses one, then theirs, and the host's again once they sign out", () => {
        const { rerender } = render(<RequestNounSync />);

        expect([spoken("merge request"), spoken("pull request"), spoken()]).toEqual(["merge request", "pull request", "pull request"]);

        server.requestNoun = "merge request";
        rerender(<RequestNounSync />);

        expect([spoken("merge request"), spoken("pull request"), spoken()]).toEqual(["merge request", "merge request", "merge request"]);

        server.requestNoun = "host";
        rerender(<RequestNounSync />);

        expect(spoken("pull request")).toBe("pull request");

        server.requestNoun = "merge request";
        rerender(<RequestNounSync />);
        server.userId = undefined;
        rerender(<RequestNounSync />);

        expect(spoken("pull request")).toBe("pull request");
    });
});
