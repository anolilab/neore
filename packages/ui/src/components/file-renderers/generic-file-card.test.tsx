// @vitest-environment jsdom

/** A file's name and type come from outside: no spelling of them may crash the card. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

// eslint-disable-next-line no-restricted-syntax -- vi.mock is hoisted; there is nothing to inject into
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const { default: GenericFileCard } = await import("./generic-file-card");

const shown = (props: { filename?: string; mediaType?: string }): string => {
    const host = document.createElement("div");
    const root = createRoot(host);

    act(() => root.render(<GenericFileCard {...props} />));

    const text = host.textContent ?? "";

    act(() => root.unmount());

    return text;
};

describe("GenericFileCard", () => {
    it.each(["x.constructor", "x.__proto__", "x.toString", "x.hasOwnProperty"])("shows a file named %s", (filename) => {
        expect(shown({ filename })).toContain(filename);
    });

    it.each(["constructor", "__proto__", "toString"])("shows a file of media type %s", (mediaType) => {
        expect(shown({ filename: "notes", mediaType })).toContain(mediaType);
    });
});
