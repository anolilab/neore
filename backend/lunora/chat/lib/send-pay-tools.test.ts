import { describe, expect, it } from "vitest";

import { isSendOrPayKey, isSendOrPayTool } from "./send-pay-tools";
import { isAlwaysAllowRefused, resolveToolPermission, resolveToolPermissionWithGrant, toolPermissionKey } from "./tool-permissions";

describe("isSendOrPayTool", () => {
    it.each([
        "send_email",
        "sendEmail",
        "send-message",
        "SendMessage",
        "HTTPPost",
        "gmail.send",
        "slack_send_message",
        "slack_schedule_message",
        "notion-create-comment",
        "add_reply_to_pull_request_comment",
        "pull_request_review_write",
        "post_message",
        "publishPage",
        "create_order",
        "make_payment_and_pay",
        "checkOut",
        "check_out",
        "purchase",
        "transfer_funds",
        "create_refund",
        "charge_card",
        "invite_user",
        "email_report",
        "get_and_send_report",
        "draft_and_send",
        "send_draft",
        "make_payment",
        "create_payment",
        "process_payment",
        "execute_payment",
        "submit_payment",
        "create_payment_intent",
        "confirm_payment_intent",
        "capture_payment_intent",
        "payments_create",
        "create_subscription",
        "subscriptions_create",
        "finalize_invoice",
        "create_message",
        "add_message",
        "create_chat_message",
        "conversations_add_message",
        "CreateMessage",
        "message_user",
        "capture_order",
        "authorize_order",
        "authorise_order",
        "complete_order",
        "pay_order",
        "authorize_payment",
        "authorise_payment",
        "approve_payment",
        "complete_payment",
        "release_payment",
        "schedule_payment",
        "create_message_from_template",
        "create_payment_with_method",
        "place_order_with_payment_method",
        "message_user_with_template",
        "submit_form",
        "place_order",
        "order_pizza",
        "find_and_message_user",
        "postmessage",
        "sendsms",
        "sendinvoice",
        "create_and_submit_pull_request_review",
    ])("%s sends or pays", (name) => {
        expect(isSendOrPayTool(name)).toBe(true);
    });

    it.each([
        "get_post",
        "getPost",
        "list_payments",
        "get_payment",
        "list_messages",
        "get_message",
        "search_messages",
        "delete_message",
        "create_draft_message",
        "list_subscriptions",
        "get_subscription",
        "cancel_subscription",
        "get_invoice",
        "create_invoice",
        "update_message",
        "edit_message",
        "archive_message",
        "label_message",
        "retrieve_message",
        "message_count",
        "summarize_messages",
        "translate_message",
        "create_message_template",
        "message_templates_list",
        "retrieve_payment_intent",
        "payment_methods_list",
        "update_payment_method",
        "detach_payment_method",
        "create_payment_method",
        "sort_order",
        "update_order_status",
        "order_get",
        "order_list",
        "order_status",
        "order_history",
        "create_order_template",
        "search_sent",
        "list-orders",
        "slack_search_public",
        "read_comment",
        "delete_comment",
        "create_draft",
        "create_draft_reply",
        "create_page",
        "update_issue",
        "create_issue",
        "create_email_filter",
        "postgres_query",
        "reorder_blocks",
    ])("%s does not", (name) => {
        expect(isSendOrPayTool(name)).toBe(false);
    });
});

describe("a tool that sends or pays", () => {
    // An allow counts only under a server's name and address (`mcp-tool-key.ts`).
    const boundTo = (name: string): string => `${name}@${"0".repeat(32)}`;
    const send = { annotations: { readOnlyHint: true }, key: toolPermissionKey("mcp", "send_email", boundTo("Mail")), source: "mcp" as const };
    const alwaysStored = { [send.key]: "auto" as const };

    it("is refused 'always' for MCP and connector keys only, also with a colon in the server's name", () => {
        expect(isAlwaysAllowRefused(send.key)).toBe(true);
        expect(isAlwaysAllowRefused("connector:slack:slack_send_message")).toBe(true);
        expect(isSendOrPayKey("mcp:my:get:send_email")).toBe(true);
        expect(isAlwaysAllowRefused("mcp:Mail:get_post")).toBe(false);
        expect(isAlwaysAllowRefused("device:d1:send_email")).toBe(false);
    });

    it("asks although its server calls it read-only, and although an 'always' is stored", () => {
        expect(resolveToolPermission(send, undefined)).toBe("ask");
        expect(resolveToolPermission(send, alwaysStored)).toBe("ask");
        expect(resolveToolPermission(send, { [send.key]: "off" })).toBe("off");
    });

    it("is not run unattended on a stored 'always' or a read-only hint", () => {
        expect(resolveToolPermission(send, alwaysStored, { headless: true })).toBe("off");
        expect(resolveToolPermission(send, undefined, { headless: true })).toBe("off");
        expect(resolveToolPermission(send, alwaysStored, { headless: true, headlessCanAsk: true })).toBe("ask");
    });

    it("still takes a time-boxed allow", () => {
        expect(resolveToolPermissionWithGrant(send, alwaysStored, { now: 1, timedGrants: { [send.key]: 2 } })).toStrictEqual({ mode: "auto", timedUntil: 2 });
    });

    it("leaves a stored 'always' on a tool that does neither", () => {
        const read = { key: toolPermissionKey("mcp", "get_post", boundTo("Blog")), source: "mcp" as const };

        expect(resolveToolPermission(read, { [read.key]: "auto" })).toBe("auto");
    });
});
