/** The inputs of a run are asked for by the workflow's own fields and handed over as their types. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import RunInputsDialog from "./run-inputs-dialog";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

afterEach(cleanup);

const open = () => {
    const onStart = vi.fn();

    render(
        <RunInputsDialog
            onClose={vi.fn()}
            onStart={onStart}
            schema={{
                properties: {
                    count: { type: "number" },
                    tags: { items: { type: "string" }, type: "array" },
                    topic: { description: "What about", type: "string" },
                },
                required: ["topic"],
                type: "object",
            }}
        />,
    );

    return onStart;
};

/** An optional field's name ends with that word, so a field is found by how it starts. */
const type = (field: string, value: string) => {
    fireEvent.change(screen.getByRole(field === "count" ? "spinbutton" : "textbox", { name: (name) => name.startsWith(field) }), { target: { value } });
};

describe("starting a run with inputs", () => {
    it("hands over the filled fields as their types, without the empty optional ones", () => {
        const onStart = open();

        type("topic", "tides");
        type("count", "2");
        fireEvent.click(screen.getByRole("button", { name: "Start the run" }));

        expect(onStart).toHaveBeenCalledWith({ count: 2, topic: "tides" });
    });

    it("takes a list of texts one per line, or as JSON", () => {
        const onStart = open();

        type("topic", "tides");
        type("tags", "moon\n\nsea, salt");
        fireEvent.click(screen.getByRole("button", { name: "Start the run" }));
        expect(onStart).toHaveBeenLastCalledWith({ tags: ["moon", "sea, salt"], topic: "tides" });

        type("tags", '["moon"]');
        fireEvent.click(screen.getByRole("button", { name: "Start the run" }));
        expect(onStart).toHaveBeenLastCalledWith({ tags: ["moon"], topic: "tides" });
    });

    it("says which field does not fit, and starts nothing", () => {
        const onStart = open();

        type("topic", "tides");
        type("tags", "[1]");
        fireEvent.click(screen.getByRole("button", { name: "Start the run" }));

        expect(screen.getByRole("alert").textContent).toContain("tags");
        expect(onStart).not.toHaveBeenCalled();
    });
});
