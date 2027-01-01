/** The job a turn's end queues to compare the files it changed with the person's other chats (`lib/file-overlap.ts`). */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { noteChangedFiles } from "./lib/file-overlap";

export const recordChangedFiles = internalMutation
    .input({ endedAt: v.number(), paths: v.array(v.string().max(1024)), sessionId: v.id("acpSessions"), startedAt: v.number() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await noteChangedFiles(ctx, args);

        return null;
    });
