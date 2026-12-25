/** The rows of a declared type: typed as they are, checked as a run would, and replaced when something else changes the type. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import SchemaEditor from "./schema-editor";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

afterEach(cleanup);

const CHOICE = { properties: { mood: { enum: ["calm"], type: "string" } }, type: "object" };

const show = (initial: unknown) => {
    const seen: { schema: unknown } = { schema: initial };
    const Host = () => {
        const [schema, setSchema] = useState(initial);

        seen.schema = schema;

        return (
            <>
                <SchemaEditor onChange={setSchema} schema={schema} />
                <button
                    onClick={() => {
                        setSchema(initial);
                    }}
                    type="button"
                >
                    Undo
                </button>
            </>
        );
    };

    render(<Host />);

    return seen;
};

const input = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });

const type = (name: string, value: string) => {
    fireEvent.change(input(name), { target: { value } });
};

describe("the rows of a type", () => {
    it("leaves the choices as they are typed, and stores them without the spaces", () => {
        const seen = show(CHOICE);

        type("Choices, separated by commas", "calm, very ");

        expect(input("Choices, separated by commas").value).toBe("calm, very ");
        expect(seen.schema).toMatchObject({ properties: { mood: { enum: ["calm", "very"] } } });
    });

    it("says why a run would refuse them", () => {
        show(CHOICE);
        expect(screen.queryByRole("alert")).toBeNull();

        type("Choices, separated by commas", "");
        expect(screen.getByRole("alert").textContent).toContain("mood");

        type("Choices, separated by commas", "calm");
        type("Field name", "1st");
        expect(screen.getByRole("alert").textContent).toContain("1st");
    });

    it("shows what an undo brought back", () => {
        show(CHOICE);

        type("Field name", "tone");
        fireEvent.click(screen.getByRole("button", { name: "Undo" }));

        expect(input("Field name").value).toBe("mood");
    });
});
