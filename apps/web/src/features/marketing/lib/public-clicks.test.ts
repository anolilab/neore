import { describe, expect, it } from "vitest";

import { pageOf, targetOf } from "./public-clicks";

const ORIGIN = "https://neore.test";

describe("targetOf", () => {
    it.each([
        ["/chat", "chat"],
        ["/chat?prompt=my%20secret%20plan", "chat"],
        ["/auth/sign-up?redirectTo=%2Fchat", "sign_up"],
        ["/auth/sign-in", "sign_in"],
        ["/de/auth/sign-up", "sign_up"],
        ["/ja/download", "download"],
        ["/download", "download"],
        ["https://neore.test/download", "download"],
        ["mailto:sales@neore.ai?subject=Hello", "sales"],
    ])("counts %s as %s", (href, target) => {
        expect(targetOf(href, ORIGIN)).toBe(target);
    });

    it.each(["/models", "#pricing", "https://elsewhere.test/chat", "mailto:security@neore.ai", "", "https://["])("does not count %s", (href) => {
        expect(targetOf(href, ORIGIN)).toBeUndefined();
    });
});

describe("pageOf", () => {
    it.each([
        ["/", "main"],
        ["/de", "main"],
        ["/de/models", "models"],
        ["/coding-agents", "coding-agents"],
        ["/models/gpt-5-nano", "models"],
    ])("reads %s as %s", (pathname, page) => {
        expect(pageOf(pathname)).toBe(page);
    });
});
