/** The model a turn nobody typed runs on in a chat. Apart from the agent run, so a mutation can read it without loading that. */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";

import type { Doc } from "../_generated/dataModel";

/** The model a turn in the chat uses now: the active agent's if the chat was switched, else its own, else the default. */
export const modelOfThread = (thread: Doc<"threads"> | null): string => thread?.activeAgent?.model || thread?.model || DEFAULT_CHAT_MODEL;
