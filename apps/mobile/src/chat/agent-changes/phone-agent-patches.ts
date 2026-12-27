import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import { getClient } from "../../lib/lunora";
import { createAgentPatches } from "./agent-patches";

/** The app's own: asks the server for one patch at a time. */
export const agentPatches = createAgentPatches(async (threadId, rowId) => {
    const { patch } = await getClient().query(api.chat.agent_patch.getAgentPatch, { messageId: rowId as Id<"messages">, threadId: threadId as Id<"threads"> });

    return patch;
});
