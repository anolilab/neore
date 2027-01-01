/**
 * Which of their MCP servers and connected apps a person lets coding agents on their own computers use (`userSettings.codingAgentServers`), and the
 * check every request of such an agent passes first (`acp/mcp-proxy.ts`). None until the person allows one.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { refuseNotOwnSession } from "../auth/lib/caller-session";
import { saveUserSettings } from "../auth/lib/preference-writes";
import { isServerChoiceKey, serverKeyOf } from "../bots/tool-selectors";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { DEVICE_SIGNATURE_WINDOW_MS } from "../devices/lib/constants";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimOnce } from "../lib/claim-once";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { MAX_CODING_AGENT_SERVERS } from "./lib/connected-servers";
import { NEORE_TOOLS_KEY } from "./lib/own-tools-key";
import { judgeOpenSession } from "./lib/open-session";
import { hostOrganizationRefusalCode } from "./lib/organization-cap";
import { taintOfSession } from "./lib/session-taint";

/** A key holds a server's encoded address: up to nine characters for one of the address, and its kind. */
const MAX_SERVER_KEY = MAX_LENGTH.url * 9 + 16;

/** The keys of the servers the caller allows. */
export const listCodingAgentServers = authQuery
    .input({})
    .output(v.array(v.string()))
    .query(async ({ ctx }) => {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId: ctx.user.userId } });

        return settings?.codingAgentServers ?? [];
    });

/**
 * Allows one server, or takes it back. Refused while impersonating: it decides what the person's own sign-ins may be used for. Allowing takes a server
 * the person has: one of their saved servers by its address, or a connected app by its slug. Keys of saved servers that are gone are dropped with
 * every write, and by the save that removes the server (`forgetGoneServers`), so a server removed and added again is asked about again.
 */
export const setCodingAgentServer = authMutation
    .use(rateLimit("chat/update"))
    // The key carries the server's address, so it stays out of the request log.
    .input({ allowed: v.boolean(), serverKey: v.sensitive(v.string().max(MAX_SERVER_KEY)) })
    .output(v.null())
    .mutation(async ({ args: { allowed, serverKey }, ctx }) => {
        const { userId } = ctx.user;

        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Not available while acting as another person.");
        }

        if (allowed) {
            await refuseNotOwnSession(ctx, "Only the person can allow this, in their own sign-in.");
        }

        // Never echo the key back: it holds a server's address.
        if (!isServerChoiceKey(serverKey) && serverKey !== NEORE_TOOLS_KEY) {
            throw new LunoraError("BAD_REQUEST", "Unknown server");
        }

        const [settings, preferences, connections] = await Promise.all([
            ctx.db.userSettings.findFirst({ where: { userId } }),
            ctx.db
                .query("aiUserPreferences")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .unique(),
            ctx.db
                .query("userConnectors")
                .withIndex("by_user_and_definition", (q) => q.eq("userId", userId))
                .collect(),
        ]);
        const connected = connections.filter((row) => row.encryptedTokens !== undefined);
        const { page: definitions } =
            connected.length === 0
                ? { page: [] }
                : await ctx.db.connectorDefinitions.findMany({
                      limit: connected.length,
                      where: { _id: { in: connected.map((row) => row.connectorDefinitionId) } },
                  });
        // Neore's own tools (`own-tools.ts`) are always the person's to allow.
        const known = new Set([
            NEORE_TOOLS_KEY,
            ...(preferences?.mcpServers ?? []).map((server) => serverKeyOf({ url: server.url })),
            ...definitions.map((definition) => serverKeyOf({ connectorSlug: definition.slug })),
        ]);

        if (allowed && !known.has(serverKey)) {
            throw new LunoraError("BAD_REQUEST", "Unknown server");
        }

        const next = (settings?.codingAgentServers ?? []).filter((key) => key !== serverKey && known.has(key));

        if (allowed) {
            next.push(serverKey);
        }

        if (next.length > MAX_CODING_AGENT_SERVERS) {
            throw new LunoraError("BAD_REQUEST", `Coding agents can use at most ${String(MAX_CODING_AGENT_SERVERS)} servers. Take one back first.`);
        }

        await saveUserSettings(ctx.db, settings, userId, { codingAgentServers: next }, ctx.user.activeOrganization?.id ?? null);
        ctx.log.event("acp.set_coding_agent_server", { allowed, count: next.length });

        return null;
    });

const NONCE_SCOPE = "host-mcp-call";

/** Past the window in which the signed request would still be fresh, either side of now. */
const NONCE_TTL_MS = 2 * DEVICE_SIGNATURE_WINDOW_MS + 60_000;

/**
 * Whether the person's own words alone began this turn of theirs, as far as is stored here. Every doubt says no: the turn is over, somebody or something else
 * sent its prompt, an admin acting as the person did, the agent's session was forked or loaded with what nobody here knows it read (`restored`, whose requests only
 * the computer's window allows), or a taint of it is on record (`taintOfSession`). A quote in an earlier prompt leaves none: whether
 * work on that can still go on, the computer knows, and then vouches for no turn.
 */
const isInOwnWords = (turn: Doc<"persistentStreams">, { session, userId }: { session: Doc<"acpSessions">; userId: string }): boolean =>
    turn.hostOwnWords === true &&
    turn.userId === userId &&
    isLiveStream(turn) &&
    turn.hostOrigin === undefined &&
    turn.hostImpersonated !== true &&
    session.restored !== true &&
    taintOfSession(session).length === 0;

/**
 * Lets one request of a paired computer through, or says why not: the per-device limit (keyed by the VERIFIED device, so a forged request spends
 * nobody's budget), the session and its chat (`judgeOpenSession`), the organization's cap on agents on a computer, and, for a call, its nonce, so a
 * signed call that is sent again never runs again. A session the backend does not know yet (typed on the computer: its row is made once the agent
 * has opened) may read the list of servers and tools, and call nothing.
 *
 * `ownWordsTurnId`: the turn the computer vouches for as begun by the person's own words, which it alone knows in full (a "Continue" is taken as the prompt
 * before it was). It is believed only together with what is stored here of that very turn ({@link isInOwnWords}).
 */
export const admitHostMcpRequest = internalMutation
    .input({
        deviceId: v.string().max(MAX_LENGTH.id),
        nonce: v.optional(v.string().max(MAX_LENGTH.id)),
        ownWordsTurnId: v.optional(v.string().max(MAX_LENGTH.id)),
        sessionId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.union(
            // `asksAlways`: the session holds what an API key sent, so its agent asks about every call, one that only reads included.
            // `isOwnWords`: the person's own words began the turn that runs, for certain. Without it their Auto lifts nothing of a tool that changes something.
            v.object({
                allowed: v.array(v.string()),
                asksAlways: v.boolean(),
                isOwnWords: v.boolean(),
                outcome: v.literal("admitted"),
                threadId: v.union(v.string(), v.null()),
            }),
            v.object({ outcome: v.literal("limited") }),
            v.object({
                outcome: v.literal("refused"),
                reason: v.union(
                    v.literal("ended"),
                    v.literal("locked"),
                    v.literal("not_allowed"),
                    v.literal("organization_cap"),
                    v.literal("replayed"),
                    v.literal("unknown_session"),
                ),
            }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const limited = await checkRateLimit(ctx, "hosts/mcp", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" as const };
        }

        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;
        const session = device ? await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: args.sessionId } }) : null;
        const isNewToUs = session === null && args.nonce === undefined;
        let threadId: string | null = null;
        let isOwnWords = false;

        if (!isNewToUs) {
            const judged = await judgeOpenSession(ctx, session, device);

            if (typeof judged === "string") {
                return { outcome: "refused" as const, reason: judged };
            }

            const thread = await ctx.db.threads.findFirst({ where: { _id: judged.session.threadId } });

            // `||`, not `??`: a project moved out of an organization keeps `organizationId: ""`.
            if ((await hostOrganizationRefusalCode(ctx, thread?.organizationId || thread?.capOrganizationId, judged.userId)) !== null) {
                return { outcome: "refused" as const, reason: "organization_cap" as const };
            }

            threadId = judged.session.threadId;

            // A turn an admin acting as the person began does nothing with the person's accounts, asked about or not. The chat's newest turn, ended or
            // not: a Stop ends it here before the computer has heard of it.
            const turn = await ctx.db.persistentStreams.findFirst({
                orderBy: [{ _creationTime: "desc" }],
                where: { producer: "host", threadId: judged.session.threadId },
            });

            if (args.nonce !== undefined && turn?.hostImpersonated === true) {
                return { outcome: "refused" as const, reason: "not_allowed" as const };
            }

            isOwnWords = args.ownWordsTurnId !== undefined && turn?.hostTurnId === args.ownWordsTurnId && isInOwnWords(turn, judged);
        } else if (!device?.encryptedSecret || device.viaDeviceId !== undefined || device.transport !== undefined) {
            return { outcome: "refused" as const, reason: "unknown_session" as const };
        } else if (await isAccountDeletionUnderway(ctx, device.userId)) {
            return { outcome: "refused" as const, reason: "not_allowed" as const };
        }

        const { userId } = device!;

        if (args.nonce !== undefined && !(await claimOnce(ctx, NONCE_SCOPE, `${userId}:${args.nonce}`, NONCE_TTL_MS, userId))) {
            return { outcome: "refused" as const, reason: "replayed" as const };
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        return {
            allowed: settings?.codingAgentServers ?? [],
            asksAlways: session?.originPrompted === true,
            isOwnWords,
            outcome: "admitted" as const,
            threadId,
        };
    });
