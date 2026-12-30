import type { Flags } from "./args";
import { UsageError } from "./args";
import { NeoreClient } from "./client";
import type { Context } from "./commands";
import { readConfig, resolveCredentials } from "./config";

/** The API client of one command: the key and the address from its flags, else the environment, else the saved login. */
export const clientFor = async (context: Context, flags: Flags): Promise<NeoreClient> => {
    const file = await readConfig(context.configFile);
    const credentials = resolveCredentials(file, context.io.env);
    const apiKey = flags["api-key"] ?? credentials.apiKey;
    const apiUrl = flags["api-url"] ?? credentials.apiUrl;

    if (!apiUrl) {
        throw new UsageError("No API URL configured. Run `neore login --api-url <url>` or set NEORE_API_URL.");
    }

    if (!apiKey) {
        throw new UsageError("Not logged in. Run `neore login` or set NEORE_API_KEY.");
    }

    return new NeoreClient({ apiKey, baseUrl: apiUrl, fetch: context.fetch });
};
