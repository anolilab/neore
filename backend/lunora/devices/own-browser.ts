/** Pairing the person's own browser through the Neore extension (`lib/extension.ts`). Everything after it is what every device does. */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import { requireLiveSignIn } from "../auth/lib/live-sign-in";
import { authAction, rateLimit } from "../lib/crpc";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { MAX_LENGTH } from "../lib/validators";
import { isOwnBrowserOn } from "./lib/extension";
import { assertMayPair, assertRoomForDevice, insertDevice } from "./lib/register";
import { vDevicePlatform } from "./validators";

/** Whether the extension may offer it to the caller at all. */
export const getOwnBrowserAccess = authAction
    .input({})
    .output(v.object({ available: v.boolean() }))
    .action(async ({ ctx }) => {
        return { available: ctx.user.impersonatedBy === undefined && (await isOwnBrowserOn(ctx.user.userId)) };
    });

/** The row of the caller's browser. Internal: `pairOwnBrowser` has checked the flag, which a mutation cannot. */
export const insertOwnBrowser = internalMutation
    .input({ name: v.string().max(80), platform: vDevicePlatform, userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ deviceId: v.string(), secret: v.string() }))
    .mutation(async ({ args, ctx }) => {
        await requireLiveSignIn(ctx);
        await assertMayPair(ctx, args.userId);
        await assertRoomForDevice(ctx, args.userId);

        const paired = await insertDevice(ctx, { alertPending: true, name: args.name, platform: args.platform, transport: "extension", userId: args.userId });

        // As `registerDevice`: the pending alert is found by the shard's sweep even when nothing else runs there.
        await noteShardActivity(ctx, args.userId);

        return paired;
    });

/** Pairs the browser the extension runs in. The secret is in the answer once; the extension keeps it in its own storage. */
export const pairOwnBrowser = authAction
    .use(rateLimit("devices/register"))
    .input({
        name: v.string().check((value) => value.trim().length > 0 && value.length <= 80, { message: "Name must be 1-80 characters" }),
        platform: vDevicePlatform,
    })
    .output(v.object({ deviceId: v.string(), secret: v.string() }))
    .action(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A browser cannot be paired while impersonating");
        }

        if (!(await isOwnBrowserOn(userId))) {
            throw new LunoraError("FORBIDDEN", "Agents in your own browser are not available to you yet");
        }

        return await ctx.runMutation(internal.devices.own_browser.insertOwnBrowser, { name: args.name.trim(), platform: args.platform, userId });
    });
