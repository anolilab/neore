export type TypedBoxStep = "filled" | "sent all" | "sent some" | "undone";

/** What a message box may say after these steps, for the tests of the rule and of the desktop window's copy of it. */
export const TYPED_BOX_CASES: ReadonlyArray<{ isTyped: boolean; steps: ReadonlyArray<TypedBoxStep> }> = [
    { isTyped: true, steps: [] },
    { isTyped: true, steps: ["undone"] },
    { isTyped: true, steps: ["sent some"] },
    { isTyped: true, steps: ["sent all", "undone"] },
    { isTyped: false, steps: ["filled"] },
    { isTyped: false, steps: ["filled", "undone"] },
    { isTyped: false, steps: ["filled", "sent some"] },
    { isTyped: true, steps: ["filled", "sent all"] },
    { isTyped: false, steps: ["filled", "sent all", "undone"] },
    { isTyped: true, steps: ["filled", "sent all", "undone", "sent all"] },
    { isTyped: false, steps: ["filled", "sent all", "undone", "sent all", "undone"] },
];
