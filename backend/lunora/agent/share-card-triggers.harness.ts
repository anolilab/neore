/**
 * For the suites that run on the test harness, which gives a trigger no scheduler: the card trigger rethrows a failed schedule of a
 * state flip (a card must lose a title), so those suites drop the failure and the many tests that change a shared chat's state run.
 * The trigger itself is tested in `share-card-triggers.test.ts`.
 */
import type { TriggerBuilder } from "lunorash/server";

export const withoutScheduler = <M extends { shareCardTriggers: (t: TriggerBuilder) => unknown }>(module: M): M => {
    return {
        ...module,
        shareCardTriggers: (t: TriggerBuilder) =>
            module.shareCardTriggers({
                afterUpdate: (handler: (context: never, event: never) => Promise<void>) =>
                    t.afterUpdate(async (context, event) => {
                        try {
                            await handler(context as never, event as never);
                        } catch {
                            // No scheduler in the harness.
                        }
                    }),
            } as never),
    };
};
