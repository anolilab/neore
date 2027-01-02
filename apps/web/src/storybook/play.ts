import type { screen } from "storybook/test";
import { expect, waitFor } from "storybook/test";

/**
 * Finds a button and waits until it can be pressed. A disabled button has `pointer-events: none`, and a click on it
 * throws: a button that turns on once its data is in the query cache can trail the mock's answer (`lunoraAnswered`).
 * The button is queried again on every poll, so a remount during the wait never leaves it checking a detached node.
 * The wait outlasts `waitFor`'s 1s default: on a slow CI runner a mocked request can take longer than that to settle.
 */
export const pressable = async (root: Pick<typeof screen, "findByRole" | "getByRole">, name: string): Promise<HTMLElement> => {
    await root.findByRole("button", { name });

    await waitFor(
        async () => {
            await expect(root.getByRole("button", { name })).toBeEnabled();
        },
        { timeout: 5000 },
    );

    return root.getByRole("button", { name });
};

/**
 * Waits until the transitions on an element and inside it have ended: a toast fades in from `opacity: 0` (a popup, once it has lost
 * `data-starting-style`), and a transition moves on only as the browser draws frames, which a loaded CI runner can hold back past any
 * fixed wait. A transition that a newer style change replaces is cancelled rather than finished, so they are read again until none run.
 */
export const transitionsEnded = async (element: Element): Promise<void> => {
    // A popup mounts with `data-starting-style` and loses it a frame later: its transition starts only then, and before that no
    // transition is running yet, so a look now would take a popup still at `opacity: 0` for one that has finished.
    await waitFor(
        async () => {
            await expect(element.matches("[data-starting-style]") || element.querySelector("[data-starting-style]") !== null).toBe(false);
        },
        { timeout: 5000 },
    );

    for (;;) {
        const running = element.getAnimations({ subtree: true }).filter((animation) => animation instanceof CSSTransition);

        if (running.length === 0) {
            return;
        }

        await Promise.allSettled(running.map(async (animation) => await animation.finished));
    }
};

/** A story at the size of a phone. It is set on the story, so it holds in every Vitest project. */
export const PHONE = { globals: { viewport: { isRotated: false, value: "mobile" } } } as const;

/** In the page from edge to edge, not only in the DOM: nobody has to push the page sideways to reach it. */
export const expectInPage = async (element: HTMLElement): Promise<void> => {
    const { left, right } = element.getBoundingClientRect();

    await expect(element).toBeVisible();
    await expect(left).toBeGreaterThanOrEqual(0);
    await expect(right).toBeLessThanOrEqual(globalThis.innerWidth);
};

/** How many times `animationsEnded` looks again for animations a newer style change started. */
const MAX_ANIMATION_PASSES = 10;

/**
 * Like {@link transitionsEnded}, for a popup that fades in with a CSS animation (Base UI menus, tooltips) rather than a transition:
 * every finite animation or transition under `element` is awaited, and read again until none run.
 */
export const animationsEnded = async (element: Element): Promise<void> => {
    // A finished animation that holds its end state (`fill-mode: forwards`) is still returned, so only those that have not
    // finished count, and the passes are capped: a bad state fails the story instead of freezing it.
    for (let pass = 0; pass < MAX_ANIMATION_PASSES; pass += 1) {
        const running = element
            .getAnimations({ subtree: true })
            .filter((animation) => animation.playState !== "finished" && animation.effect?.getComputedTiming().iterations !== Infinity);

        if (running.length === 0) {
            return;
        }

        await Promise.allSettled(running.map(async (animation) => await animation.finished));
    }

    throw new Error(`Animations under the element were still running after ${MAX_ANIMATION_PASSES} passes`);
};

/**
 * Waits until a closing Base UI popup (a dialog, an alert dialog, a menu) has played its exit animation. Once closed
 * (`data-closed`), the popup stays mounted until its exit animations finish, and an animation moves on only as the browser
 * draws frames, which a loaded CI runner can hold back past `waitFor`'s 1s default. Take the popup before the press that
 * closes it, and check that it is gone after this.
 */
export const exitAnimationEnded = async (popup: Element): Promise<void> => {
    await waitFor(async () => {
        await expect(popup).toHaveAttribute("data-closed");
    });
    await animationsEnded(popup);
};
