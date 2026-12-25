/* eslint-disable testing-library/no-node-access, unicorn/no-incorrect-template-string-interpolation -- what the renderer made of a hostile text is what these read; `{id}` is the rules' own placeholder */
/** Host text through the real renderer: references become links to the host, uploads load through the backend, and nothing else does. */
import type { HostTextRules } from "@neore/backend/source-control/types";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { HostTextContext } from "../lib/use-media";
import HostMarkdown from "./host-markdown";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("../lib/use-media", async () => {
    const { createContext } = await import("react");

    return {
        HostTextContext: createContext(null),
        useMediaUrl: (_address: unknown, commentId: string | null, url: string) => {
            return { isUnavailable: false, src: `https://backend.test/media?comment=${String(commentId)}&url=${url}` };
        },
    };
});

const PAGE = "https://git.example.com/group/app";
const UPLOAD = `${PAGE}/uploads/${"a".repeat(32)}`;
const RULES: HostTextRules = {
    lineBreaks: true,
    references: {
        commit: `${PAGE}/-/commit/{id}`,
        numbers: [
            { prefix: "#", url: `${PAGE}/-/issues/{id}` },
            { prefix: "!", url: `${PAGE}/-/merge_requests/{id}` },
        ],
        person: "https://git.example.com/{id}",
    },
    uploads: { prefixes: [`${PAGE}/uploads/`], root: PAGE },
};

const ADDRESS = { number: 7, repository: "git.example.com/group/app" };

const show = (text: string, rules: HostTextRules | null = RULES, address: typeof ADDRESS | null = ADDRESS) =>
    render(
        <HostTextContext value={rules === null ? null : ({ rules, ...(address !== null && { address }) } as never)}>
            <HostMarkdown commentId="c1" text={text} />
        </HostTextContext>,
    ).container;

/** The words of the text's links. The renderer asks before one is followed, so a link is a control that keeps its address to itself. */
const references = (container: HTMLElement): string[] => [...container.querySelectorAll('[data-streamdown="link"]')].map((link) => link.textContent ?? "");

describe("references", () => {
    it.each([
        ["Fixes #12, see !5.", ["#12", "!5"]],
        ["Broken since 4803c71e6b18 (thanks @ada-l)", ["4803c71e6b18", "@ada-l"]],
        ["**@ada** and\n- #1", ["@ada", "#1"]],
    ])("in %j become links", (text, expected) => {
        expect(references(show(text))).toEqual(expected);
    });

    it.each([
        ["another repository's number", "acme/app#12 and other!5"],
        ["an address", "write to ada@example.com?"],
        ["a package", "bump @types/node"],
        ["a number and a word that are no commits", "1234567 defaced"],
        ["code", "`#12` and\n\n```\n@ada 4803c71e6b18\n```"],
        ["an anchor", "docs/#12 or page#12"],
    ])("are not seen in %s", (_name, text) => {
        expect(references(show(text)).filter((link) => link !== "ada@example.com")).toEqual([]);
    });

    it("stay text without rules, and where the host has no page for them", () => {
        expect(references(show("#12 @ada", null))).toEqual([]);
        expect(references(show("@ada", { ...RULES, references: { ...RULES.references, person: null } }))).toEqual([]);
    });

    it("leave a link as it was written", () => {
        expect(references(show("[see #12](https://elsewhere.test/x)"))).toEqual(["see #12"]);
    });
});

it("keeps a line break where the host does", () => {
    expect(show("one\ntwo").querySelectorAll("br")).toHaveLength(1);
    expect(show("one\ntwo", { ...RULES, lineBreaks: false }).querySelectorAll("br")).toHaveLength(0);
});

describe("images", () => {
    it("of the host's own uploads load through the backend, with the comment they are in", () => {
        show(`![Before](/uploads/${"a".repeat(32)}/before.png)`);

        expect(screen.getByRole("img", { name: "Before" }).getAttribute("src")).toBe(`https://backend.test/media?comment=c1&url=${UPLOAD}/before.png`);
    });

    it("written as HTML by the host's editor load the same way", () => {
        show(`<img width="400" alt="After" src="${UPLOAD}/after.png" onerror="alert(1)">`);

        const image = screen.getByRole("img", { name: "After" });

        expect(image.getAttribute("src")).toContain("backend.test");
        expect(image.getAttribute("onerror")).toBeNull();
    });

    it("are videos by their name, or when their address stands alone", () => {
        const named = show(`![Demo](${UPLOAD}/demo.mp4)`);
        const lone = show(`${UPLOAD}/demo`);

        expect(named.querySelector("video")?.getAttribute("aria-label")).toBe("Demo");
        expect(lone.querySelector("video")?.getAttribute("src")).toBe(`https://backend.test/media?comment=c1&url=${UPLOAD}/demo`);
    });

    it.each([
        ["from anywhere else", "![x](https://tracker.test/p.png)", RULES, ADDRESS],
        ["from another project", "![x](https://git.example.com/group/other/uploads/a/p.png)", RULES, ADDRESS],
        ["where uploads cannot be read", `![x](${UPLOAD}/p.png)`, RULES, null],
    ])("stay the text they are when they are %s", (_name, text, rules, address) => {
        const container = show(text, rules, address);

        expect(container.querySelector("img, video")).toBeNull();
        expect(container.textContent).toContain("![x](");
    });

    it("turn back into text when they cannot be loaded", () => {
        const container = show(`![Before](${UPLOAD}/before.png)`);

        fireEvent.error(screen.getByRole("img", { name: "Before" }));

        expect(container.querySelector("img")).toBeNull();
        expect(container.textContent).toContain(`![Before](${UPLOAD}/before.png)`);
    });
});

it("never makes HTML of a hostile text", () => {
    const container = show(`<script>alert(1)</script><a href="javascript:alert(1)">x</a> #12<img src=x onerror=alert(1)> @"><b>x`);

    expect(container.querySelector("script, img, [onerror]")).toBeNull();
    expect(container.querySelectorAll("[href]")).toHaveLength(0);
});

it("reads a text of nothing but marks in one pass", () => {
    const before = performance.now();

    show(`${"@a.".repeat(4000)} ${"#1".repeat(4000)}`);

    expect(performance.now() - before).toBeLessThan(5000);
});
