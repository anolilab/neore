/**
 * The request log must not hold a value that is a credential for someone else: a messenger platform's reply token, which lets whoever holds it
 * send the chat one reply, and a device's push token, which lets whoever holds it send that device a notification.
 *
 * Reads the names the generated shard registers as sensitive (`v.sensitive(...)` baked in by codegen), the way `snapshot-request-log-mask.test.ts`
 * does, and checks the log's own masking function over them.
 */
import { maskSensitiveArgs, SENSITIVE_ARG_MASK } from "lunorash/observability";
import { describe, expect, it } from "vitest";

import { createShardDO } from "../_generated/shard";

const shardPrototype = createShardDO().prototype as unknown as { sensitiveArgNames: (functionPath: string) => ReadonlySet<string> };

/** `sensitiveArgNames` reads no instance state, so the real override runs without a Durable Object runtime. */
const sensitiveNamesOf = (functionPath: string): ReadonlySet<string> => shardPrototype.sensitiveArgNames.call({}, functionPath);

describe("a platform's reply token and a device's push token in the request log", () => {
    it.each([
        ["messenger_respond:sendNotice", "replyToken"],
        ["messenger_respond:sendMemoryDigest", "replyToken"],
        ["messenger_respond:sendChatCommandReply", "replyToken"],
        ["messenger_respond:generateAndSendResponse", "replyToken"],
        ["messenger_functions:resetMessengerChat", "answer"],
        ["messenger_functions:stopMessengerChat", "answer"],
        ["notifications_native_push:registerPushDevice", "token"],
        ["notifications_native_push:unregisterPushDevice", "token"],
    ])("registers %s as sensitive on its %s", (functionPath, name) => {
        expect(sensitiveNamesOf(functionPath).has(name)).toBe(true);
    });

    it("masks the value in what the log keeps, and leaves the rest of the arguments", () => {
        const masked = maskSensitiveArgs({ platformChatId: "chat-1", replyToken: "reply-token-under-test" }, sensitiveNamesOf("messenger_respond:sendNotice"));

        expect(JSON.stringify(masked)).not.toContain("reply-token-under-test");
        expect(masked).toMatchObject({ platformChatId: "chat-1", replyToken: SENSITIVE_ARG_MASK });
    });
});
