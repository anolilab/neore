/** `neore policy`: checks an organization policy file without a network, and shows the policies the account is under. */
import type { OrganizationPolicy } from "@neore/backend/auth/organization-policy";
// eslint-disable-next-line import/no-extraneous-dependencies -- bundled into dist: a dependency would be left to install, and the backend is not published
import { parseOrganizationPolicyForSave } from "@neore/backend/auth/organization-policy";

import type { ParsedCommand } from "./args";
import { requireArgument } from "./args";
import type { Context } from "./commands";
import { clientFor, oneLine } from "./commands";
import { formatDate, paint, printJson, shouldUseColor } from "./render";

interface OrganizationPolicyEntry {
    id: string;
    name: string;
    policy: OrganizationPolicy | null;
    /** `false`: a policy is stored and cannot be read, so its limits hold at their strictest. */
    readable: boolean;
    revision: number | null;
    role: string;
    updatedAt: number | null;
}

/** The keys this version can put into words. */
const KNOWN_KEYS: ReadonlySet<string> = new Set(["maxThreadMode", "models", "permissionCap", "providers", "schemaVersion", "settings", "telemetry"]);

/** What a policy decides, one line per key; nothing for a key it leaves to the members. */
const linesOf = (policy: OrganizationPolicy): string[] => {
    const { maxThreadMode, models, permissionCap, providers, settings, telemetry } = policy;
    const lines = [
        ...(telemetry === "off" ? ["telemetry: off for every member"] : []),
        ...(permissionCap === undefined ? [] : [`tool permissions: at most ${permissionCap}`]),
        ...(maxThreadMode === undefined ? [] : [`chat permission mode: at most ${maxThreadMode}`]),
        ...(models ? [`models: only ${models.allowed.join(", ")}`] : []),
        ...(providers ? [`providers: only ${providers.allowed.join(", ")}`] : []),
        ...Object.entries(settings ?? {}).map(([key, { locked, value }]) => `${key}: ${value ? "on" : "off"}, ${locked ? "locked" : "members may change it"}`),
        // A server newer than this CLI: say that there is more, rather than leave it out.
        ...Object.keys(policy)
            .filter((key) => !KNOWN_KEYS.has(key))
            .map((key) => `${key}: set (update the CLI to read it)`),
    ];

    return lines.length === 0 ? ["nothing is locked or limited"] : lines.map((line) => oneLine(line));
};

const indented = (policy: OrganizationPolicy): string =>
    linesOf(policy)
        .map((line) => `  ${line}\n`)
        .join("");

/** The check the server makes before it stores a policy. A bad file exits 1, so a pipeline stops on it. */
export const policyCheck = async (context: Context, { args, flags }: ParsedCommand): Promise<boolean> => {
    const path = requireArgument(args, "file");
    // A byte order mark, which some editors write, is not JSON.
    const text = new TextDecoder("utf-8").decode(await context.readFile(path));
    const result = parseOrganizationPolicyForSave(text);

    if (flags.json) {
        printJson(context.io, result);

        return result.ok;
    }

    if (!result.ok) {
        context.io.stderr.write(`${paint(shouldUseColor(context.io.stderr, context.io.env)).red("invalid:")} ${path}: ${oneLine(result.error)}\n`);

        return false;
    }

    context.io.stdout.write(`${path} is valid.\n${indented(result.policy)}`);

    return true;
};

export const policyShow = async (context: Context, { flags }: ParsedCommand): Promise<void> => {
    const client = await clientFor(context, flags);
    const { data } = await client.request<{ data: OrganizationPolicyEntry[] }>("GET", "/organizations/policies");

    if (flags.json) {
        printJson(context.io, data);

        return;
    }

    if (data.length === 0) {
        context.io.stdout.write("You belong to no organization, so no policy applies to you.\n");

        return;
    }

    const sections = data.map(({ name, policy, readable, revision, role, updatedAt }) => {
        const heading = `${oneLine(name)} (you: ${oneLine(role)})`;

        if (!readable) {
            return `${heading}\n  the stored policy cannot be read, so its limits hold at their strictest; an owner has to save it again\n`;
        }

        return policy === null ? `${heading}\n  no policy\n` : `${heading}, revision ${String(revision)} of ${formatDate(updatedAt)} UTC\n${indented(policy)}`;
    });

    context.io.stdout.write(sections.join("\n"));
};
