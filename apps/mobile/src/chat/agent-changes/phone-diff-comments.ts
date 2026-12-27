import { randomUUID } from "expo-crypto";

import { returnedPrompts } from "../returned-prompts";
import { createDiffComments } from "./diff-comments-store";

/** The app's own. Every refusal of a chat is recorded in `returnedPrompts`. */
export const diffComments = createDiffComments({ randomId: randomUUID, refusals: returnedPrompts });
