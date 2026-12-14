import { describe, expect, it } from "vitest";

import { toRouteTarget } from "./auth-route-target";

describe(toRouteTarget, () => {
    it("keeps a bare path as it is", () => {
        expect(toRouteTarget("/chat")).toEqual({ to: "/chat" });
        expect(toRouteTarget("auth//sign-in")).toEqual({ to: "/auth/sign-in" });
    });

    it("moves the query into search", () => {
        expect(toRouteTarget("/auth/sign-in?redirectTo=%2Fchat&x=1")).toEqual({ search: { redirectTo: "/chat", x: "1" }, to: "/auth/sign-in" });
    });

    it("moves a message anchor into hash, not into the last query value", () => {
        expect(toRouteTarget("/chat/thread-7#message-abc:2")).toEqual({ hash: "message-abc:2", to: "/chat/thread-7" });
        expect(toRouteTarget("/chat/thread-7?model=gpt#message-abc")).toEqual({ hash: "message-abc", search: { model: "gpt" }, to: "/chat/thread-7" });
    });

    it("ignores an empty fragment", () => {
        expect(toRouteTarget("/chat#")).toEqual({ to: "/chat" });
    });
});
