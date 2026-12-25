import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import ComposerShapeFrame from "./composer-shape-frame";

describe(ComposerShapeFrame, () => {
    it.each([
        ["1:1", 1],
        ["16:9", 16 / 9],
        ["9:16", 9 / 16],
        ["9:19.5", 9 / 19.5],
        ["auto", 16 / 9],
        [undefined, 16 / 9],
    ])("draws %s in its shape", (ratio, expected) => {
        render(<ComposerShapeFrame ratio={ratio} />);
        const { height, width } = screen.getByTestId("shape").style;

        expect(Number.parseFloat(width) / Number.parseFloat(height)).toBeCloseTo(expected, 5);
    });
});
