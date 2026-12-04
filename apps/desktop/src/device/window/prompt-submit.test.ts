import { describe, expect, it } from "vitest";

import { PromptSubmit } from "./prompt-submit";

const setup = () => {
    const box = { value: "" };
    const sent: string[] = [];
    const answers: (() => void)[] = [];
    const failures: ((error: Error) => void)[] = [];
    const prompt = new PromptSubmit(
        {
            clear: () => {
                box.value = "";
            },
            read: () => box.value,
        },
        async (text) => {
            sent.push(text);
            await new Promise<void>((resolve, reject) => {
                answers.push(resolve);
                failures.push(reject);
            });
        },
    );

    return { answers, box, failures, prompt, sent };
};

describe("the prompt form's submit", () => {
    it("sends the text and empties the box once the send is answered", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "Fix the build.";

        const first = prompt.submit();

        expect(sent).toEqual(["Fix the build."]);
        expect(box.value).toBe("Fix the build.");

        answers[0]?.();
        await first;

        expect(box.value).toBe("");
    });

    it("does not send the same text again while the first send is waiting", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "Fix the build.";

        const first = prompt.submit();

        await prompt.submit();
        await prompt.submit();

        expect(sent).toEqual(["Fix the build."]);

        answers[0]?.();
        await first;

        // The first send is over: the same text may be sent again, as a new prompt.
        box.value = "Fix the build.";

        const again = prompt.submit();

        expect(sent).toEqual(["Fix the build.", "Fix the build."]);
        answers[1]?.();
        await again;
    });

    it("keeps text typed while the first send was waiting", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "First.";

        const first = prompt.submit();

        box.value = "Second, typed meanwhile.";
        answers[0]?.();
        await first;

        expect(box.value).toBe("Second, typed meanwhile.");
        expect(sent).toEqual(["First."]);
    });

    it("sends different text typed while the first is waiting, and clears each only when it is its own", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "First.";

        const first = prompt.submit();

        box.value = "Second.";

        const second = prompt.submit();

        expect(sent).toEqual(["First.", "Second."]);

        answers[0]?.();
        await first;

        expect(box.value).toBe("Second.");

        answers[1]?.();
        await second;

        expect(box.value).toBe("");
    });

    it("keeps the text and passes the error on when the send fails, and allows another try", async () => {
        const { box, failures, prompt, sent } = setup();

        box.value = "Fix the build.";

        const first = prompt.submit();

        failures[0]?.(new Error("the backend said no"));

        await expect(first).rejects.toThrow("the backend said no");
        expect(box.value).toBe("Fix the build.");

        const retry = prompt.submit();

        expect(sent).toHaveLength(2);
        failures[1]?.(new Error("again"));
        await expect(retry).rejects.toThrow("again");
    });

    it("sends nothing for an empty box", async () => {
        const { box, prompt, sent } = setup();

        box.value = "   \n";
        await prompt.submit();

        expect(sent).toEqual([]);
    });
});
