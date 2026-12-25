import { isFeatureFlagEnabled, readFeatureFlag } from "../../lib/feature-flag";

/** The PostHog flag of carrying a chat's work to another computer, which the web reads as well (`features/chat/handoff/handoff-plan.ts`). */
const HANDOFF_FLAG = "handoff-carries-work";

/** Read before anything new is asked of a computer; never before a branch that exists is deleted. A network call: for an action. */
export const isHandoffOn = async (userId: string): Promise<boolean> => await isFeatureFlagEnabled(HANDOFF_FLAG, userId);

/** The same with `undefined` for no answer: a computer drops what it named on "off", and must not when nobody knows. */
export const readHandoffFlag = async (userId: string): Promise<boolean | undefined> => await readFeatureFlag(HANDOFF_FLAG, userId);
