import { AUDIT_GROUPS, AUDIT_KINDS } from "@neore/backend/organization-security/audit-kinds";
import { describe, expect, it, vi } from "vitest";

import { auditExportText, collectAuditEntries, csvCell } from "./audit-export";
import type { AuditEntry } from "./describe-audit";
import { auditDetail, auditLabel, GROUP_LABELS, partyName } from "./describe-audit";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings[0], message: strings[0] };
        },
    };
});

const translate = (descriptor: { id: string; message?: string }) => descriptor.message ?? descriptor.id;

const ENTRY: AuditEntry = {
    actor: { email: "ada@example.com", id: "u1", name: "Ada", type: "person" },
    at: Date.UTC(2026, 11, 26),
    id: "e1",
    kind: "member.role_changed",
};

describe("what an audit event says", () => {
    it("has words for every kind and group", () => {
        const kinds = Object.values(AUDIT_KINDS).flat();

        expect(kinds.filter((kind) => translate(auditLabel(kind)) === kind)).toStrictEqual([]);
        expect(AUDIT_GROUPS.filter((group) => GROUP_LABELS[group] === undefined)).toStrictEqual([]);
    });

    it("shows a kind it does not know rather than hide it", () => {
        expect(translate(auditLabel("vault.opened"))).toBe("vault.opened");
        expect(translate(auditLabel("constructor"))).toBe("constructor");
    });

    it("tells what it was and became, and how a sign-in was proved", () => {
        expect(auditDetail({ from: "member", kind: "member.role_changed", to: "admin" }, translate)).toBe("member → admin");
        expect(auditDetail({ kind: "session.started", to: "password+second_factor+app:mobile" }, translate)).toBe("password, second factor, phone app");
        expect(auditDetail({ kind: "policy.changed", to: "permissionCap,models" }, translate)).toBe("permissionCap, models");
        expect(auditDetail({ kind: "sso.added" }, translate)).toBeUndefined();
        expect(auditDetail({ from: "none", kind: "security.ip_ranges_changed", to: "listed" }, translate)).toBe("not set → only listed addresses");
    });

    it("names people, support, the system and an erased account", () => {
        expect(partyName({ type: "person", name: "Ada" }, translate, (email) => email)).toBe("Ada");
        expect(partyName({ type: "person", email: "ada@example.com" }, translate, (email) => email)).toBe("ada@example.com");
        expect(partyName({ type: "person", email: "ada@example.com" }, translate, () => "Hidden")).toBe("Hidden");
        expect(partyName({ type: "support" }, translate, (email) => email)).toBe("Neore support");
        expect(partyName({ type: "system" }, translate, (email) => email)).toBe("Neore");
        expect(partyName({ type: "deleted" }, translate, (email) => email)).toBe("Deleted account");
    });
});

describe("an exported log", () => {
    it.each([
        ["=HYPERLINK(1)", "'=HYPERLINK(1)"],
        ["+49", "'+49"],
        ["-1", "'-1"],
        ["@me", "'@me"],
        ['Ada "the" Lovelace', '"Ada ""the"" Lovelace"'],
        ["a,b", '"a,b"'],
        ["line\nbreak", '"line\nbreak"'],
        ["plain", "plain"],
    ])("writes the cell %j so that a spreadsheet reads it as text", (value, cell) => {
        expect(csvCell(value)).toBe(cell);
    });

    it("is one row an event, in the stored words", () => {
        const [header, row, end] = auditExportText([{ ...ENTRY, from: "member", to: "admin", viaSupport: true }], "csv").split("\r\n", 3);

        expect(header).toBe(
            "\u{FEFF}time,event,actor_type,actor_id,actor_email,actor_name,subject_id,subject_email,subject_name,from,to,item_id,invited,via_support",
        );
        expect(row).toBe("2026-12-26T00:00:00.000Z,member.role_changed,person,u1,ada@example.com,Ada,,,,member,admin,,,yes");
        expect(end).toBe("");
        expect(JSON.parse(auditExportText([ENTRY], "json"))).toStrictEqual([
            { actor: ENTRY.actor, id: "e1", kind: "member.role_changed", time: "2026-12-26T00:00:00.000Z" },
        ]);
    });

    it("reads every page", async () => {
        const pages: Record<string, { continueCursor: string | null; page: AuditEntry[] }> = {
            next: { continueCursor: null, page: [{ ...ENTRY, id: "e2" }] },
            start: { continueCursor: "next", page: [ENTRY] },
        };

        const entries = await collectAuditEntries(async (cursor) => pages[cursor ?? "start"]!);

        expect(entries.map((entry) => entry.id)).toStrictEqual(["e1", "e2"]);
    });
});
