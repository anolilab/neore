// @vitest-environment jsdom

/** The PPTX preview shows the deck that was asked for last, however late an earlier one finishes reading. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const zips = vi.hoisted(() => {
    return { gates: new Map<number, { release: () => void; zip: Promise<unknown> }>() };
});

// eslint-disable-next-line no-restricted-syntax -- no macro transform in this package's vitest; nothing to inject into
vi.mock("@lingui/react/macro", () => {
    // One function for every render: the component reads `t` in an effect's dependencies, as Lingui's own is stable.
    const t = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: () => null,
        useLingui: () => {
            return { t };
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- the component imports the check directly; nothing to inject into
vi.mock("@ui/utils/office-zip-limits", () => {
    return { assertOfficeZipWithinLimits: async () => {} };
});

// A deck is told apart by its byte length; its zip is read only when the test lets it.
// eslint-disable-next-line no-restricted-syntax -- the component imports the zip reader dynamically; nothing to inject into
vi.mock("jszip", () => {
    return { default: { loadAsync: async (data: ArrayBuffer) => await zips.gates.get(data.byteLength)?.zip } };
});

const deck = (length: number, text: string) => {
    let release = () => {};
    const zip = new Promise((resolve) => {
        release = () => {
            resolve({
                file: () => {
                    return { async: async () => `<a:p><a:t>${text}</a:t></a:p>` };
                },
                files: { "ppt/slides/slide1.xml": {} },
            });
        };
    });

    zips.gates.set(length, { release, zip });

    return new ArrayBuffer(length);
};

describe("PptxPreview", () => {
    it("keeps the new deck when the old one finishes reading later", async () => {
        const { PptxPreview } = await import("./pptx-preview");
        const old = deck(1, "Old deck");
        const current = deck(2, "Current deck");
        const container = document.createElement("div");
        const root = createRoot(container);

        await act(async () => {
            root.render(<PptxPreview data={old} />);
        });
        await act(async () => {
            root.render(<PptxPreview data={current} />);
        });
        await act(async () => {
            zips.gates.get(2)?.release();
        });
        await act(async () => {
            zips.gates.get(1)?.release();
        });

        expect(container.textContent).toContain("Current deck");
        expect(container.textContent).not.toContain("Old deck");

        await act(async () => {
            root.unmount();
        });
    });
});
