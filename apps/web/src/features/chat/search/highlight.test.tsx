// @vitest-environment jsdom
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import Highlight, { termsOf } from "./highlight";

const marked = (query: string, text: string): string[] => {
    render(
        <p>
            <Highlight query={query} text={text} />
        </p>,
    );

    return screen.queryAllByRole("mark").map((mark) => mark.textContent);
};

describe("Highlight", () => {
    afterEach(cleanup);

    it("marks every word of the search, whatever its case, and keeps the text whole", () => {
        expect(marked("launch page", "Launch the page, then launch again")).toStrictEqual(["Launch", "page", "launch"]);
        expect(screen.getByRole("paragraph").textContent).toBe("Launch the page, then launch again");
    });

    it("marks a quoted phrase as one, and not its words where they stand alone", () => {
        expect(marked('"rollout date"', "The rollout date moved, the date of the rollout did not")).toStrictEqual(["rollout date"]);
    });

    it("knows every quotation mark the search knows", () => {
        expect(termsOf("«rollout date» page")).toStrictEqual(["rollout date", "page"]);
    });

    it("takes signs that mean something in a pattern as they are, and marks nothing for an empty search", () => {
        expect(marked("c++ (new)", "A c++ (new) file")).toStrictEqual(["c++", "(new)"]);
        expect(termsOf("  ")).toStrictEqual([]);
    });
});
