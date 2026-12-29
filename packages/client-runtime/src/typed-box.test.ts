import { describe, expect, it } from "vitest";

import type { TypedBox } from "./typed-box";
import { typedBox } from "./typed-box";
import type { TypedBoxStep } from "./typed-box-cases";
import { TYPED_BOX_CASES } from "./typed-box-cases";

const STEPS: Record<TypedBoxStep, (box: TypedBox) => TypedBox> = {
    filled: typedBox.filled,
    "sent all": (box) => typedBox.sent(box, true),
    "sent some": (box) => typedBox.sent(box, false),
    undone: typedBox.undone,
};

describe("whether a message box may say that the person typed its text", () => {
    it.each(TYPED_BOX_CASES)("is $isTyped after $steps", ({ isTyped, steps }) => {
        let box = typedBox.empty;

        for (const step of steps) {
            box = STEPS[step](box);
        }

        expect(box.isTyped).toBe(isTyped);
    });
});
