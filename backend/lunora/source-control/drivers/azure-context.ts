/**
 * What every part of the Azure DevOps driver shares: how a repository, a pull request and a page are addressed, how a request
 * is sent and its answer read, and who is signed in. One context per organization: it is the folder of the server's address
 * (`https://dev.azure.com` + `/acme`), so one connection reaches one organization.
 *
 * Paths, fields and versions are those of Microsoft's published REST specifications for 7.1 (read 2026-12-24). What a refused
 * sign-in answers was seen on public organizations: a redirect to a sign-in page, that page itself, or data as "Anonymous".
 */
import z from "zod/v4";

import type { HostRequest, HostRequestOptions } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { pathOnServer, serverAddressOf } from "../repo-address";
import { discard, parse, readJson } from "../response";
import type { PullRequestRef } from "../types";

export const AZURE_ORIGIN = "https://dev.azure.com";

const API_VERSION = "7.1";

/** Who a token belongs to, on the origin the token is bound to: the host's profile service is on another one. */
export const CONNECTION_PATH = "/_apis/connectionData";
export const CONNECTION_VERSION = "7.1-preview.1";

export const AZURE_HEADERS: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "neore-chat",
    // With it the host answers a token it does not take with a 401 and its reason, instead of a redirect to its sign-in page.
    "X-TFS-FedAuthRedirect": "Suppress",
};

/** A personal access token goes as the password of an empty user. */
export const azureAuthorization = (token: string): string => `Basic ${btoa(`:${token}`)}`;

/** Who the host says a refused token is, on an organization with public projects: it answers 200 instead of refusing. */
const ANONYMOUS_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

const SHA = /^[\da-f]{40}$/u;

export const GUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

/** The parts of a web or API path no project or repository can be named. */
const RESERVED_NAMES: ReadonlySet<string> = new Set([".", "..", "_apis", "_git"]);
const UNSAFE_NAME = /[\p{Cc}/\\]/u;
const NAME_MAX_CHARS = 128;
const BRANCH_MAX_CHARS = 250;
const BRANCH_FORBIDDEN = /[\p{Cc}\s]/u;
const HEADS = "refs/heads/";

export const identitySchema = z.object({
    displayName: z.string().nullish(),
    id: z.string(),
    isContainer: z.boolean().nullish(),
    uniqueName: z.string().nullish(),
});

type Identity = z.infer<typeof identitySchema>;

const commitRefSchema = z.object({ commitId: z.string() });

const reviewerSchema = identitySchema.extend({ hasDeclined: z.boolean().nullish(), isRequired: z.boolean().nullish(), vote: z.int() });

export const pullSchema = z.object({
    autoCompleteSetBy: identitySchema.nullish(),
    closedDate: z.string().nullish(),
    createdBy: identitySchema.nullish(),
    creationDate: z.string(),
    description: z.string().nullish(),
    // Set only when the source branch is in another repository.
    forkSource: z.unknown().optional(),
    isDraft: z.boolean().nullish(),
    labels: z.array(z.object({ name: z.string() })).nullish(),
    lastMergeCommit: commitRefSchema.extend({ committer: z.object({ date: z.string().nullish() }).nullish() }).nullish(),
    lastMergeSourceCommit: commitRefSchema.nullish(),
    lastMergeTargetCommit: commitRefSchema.nullish(),
    mergeFailureMessage: z.string().nullish(),
    mergeStatus: z.string().nullish(),
    pullRequestId: z.int().positive(),
    repository: z.object({ id: z.string(), name: z.string(), project: z.object({ id: z.string(), name: z.string() }) }),
    reviewers: z.array(reviewerSchema).nullish(),
    sourceRefName: z.string(),
    status: z.string(),
    targetRefName: z.string(),
    title: z.string(),
});

export type Pull = z.infer<typeof pullSchema>;

const iterationSchema = z.object({ id: z.int().positive(), sourceRefCommit: commitRefSchema.nullish() });

export type Iteration = z.infer<typeof iterationSchema>;

const connectionSchema = z.object({
    authenticatedUser: z.object({
        id: z.string(),
        properties: z.object({ Account: z.object({ $value: z.string() }).nullish() }).nullish(),
        providerDisplayName: z.string().nullish(),
    }),
});

/** The signed-in person: the id the host compares people by, and the account name a person knows. */
export interface Me {
    id: string;
    login: string;
}

/** Who a `connectionData` answer names, or `null` when the token was not taken. */
export const meOf = (connection: unknown): Me | null => {
    const { authenticatedUser: user } = parse(connectionSchema, connection);
    const login = user.properties?.Account?.$value ?? user.providerDisplayName ?? "";

    return user.id.toLowerCase() === ANONYMOUS_ID || login === "" ? null : { id: user.id.toLowerCase(), login };
};

/** The entries of a list that have the shape this reads: one odd row does not hide the rest. */
export const readable = <T>(schema: z.ZodType<T>, values: unknown[]): T[] =>
    values.flatMap((value) => {
        const parsed = schema.safeParse(value);

        return parsed.success ? [parsed.data] : [];
    });

/** The person as others know them on the host. A group has no account name of its own, only a display name. */
export const loginOf = (identity: Identity | null | undefined): string =>
    (identity?.isContainer === true ? undefined : identity?.uniqueName?.trim()) || identity?.displayName?.trim() || "ghost";

/** The host stores what its own page sends with CRLF: a comparison goes by the text, not the line ends. */
export const withLineFeeds = (text: string): string => text.replaceAll("\r\n", "\n");

export const sameId = (left: string | undefined, right: string | undefined): boolean => left !== undefined && left.toLowerCase() === right?.toLowerCase();

export const requireSha = (sha: string): string => {
    if (!SHA.test(sha)) {
        throw new HostApiError("Not a commit id", 404);
    }

    return sha;
};

/** A branch's full ref name, or `undefined` for a name that cannot be one. It travels as a query or JSON value, never in a path. */
export const refOf = (branch: string): string | undefined =>
    branch === "" || branch.length > BRANCH_MAX_CHARS || BRANCH_FORBIDDEN.test(branch) ? undefined : `${HEADS}${branch}`;

export const branchOf = (refName: string): string => (refName.startsWith(HEADS) ? refName.slice(HEADS.length) : refName);

export const headOf = (pull: Pull): string => pull.lastMergeSourceCommit?.commitId ?? "";

/** The host took a write and its answer could not be read: the caller must look before it tries again. */
export const unconfirmed = (what: string): HostApiError =>
    new HostApiError(`The host's answer to the ${what} could not be read`, 0, false, { unconfirmed: true });

/** Runs `read` over `items`, at most `width` at a time (a Worker holds only a few connections open at once), and answers in their order. */
export const inParallel = async <T, R>(items: ReadonlyArray<T>, width: number, read: (item: T) => Promise<R>): Promise<R[]> => {
    const results: R[] = [];
    const waiting = [...items.entries()];
    const work = async (): Promise<void> => {
        for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
            const [index, item] = next;

            results[index] = await read(item);
        }
    };

    await Promise.all(Array.from({ length: Math.min(width, items.length) }, work));

    return results;
};

/** A refusal with a reason ("you need the permission to queue builds", "a policy is not met") is what the person needs, not that access is missing. */
export const withReason = async <T>(write: () => Promise<T>): Promise<T> => {
    try {
        return await write();
    } catch (error) {
        if (error instanceof HostApiError && error.status === 403 && !error.rateLimited && error.detail !== undefined) {
            throw new HostApiError(error.message, 422, false, { detail: error.detail });
        }

        throw error;
    }
};

const signInNeeded = (): HostApiError => new HostApiError("The host asked for a sign-in", 401);

/**
 * Azure DevOps answers a token it does not take with a sign-in page more often than with a 401: a redirect to one, or the page itself
 * as 200 or 203. None of them is data, and none of them did what was asked, a write included.
 */
const refuseSignIn = async (response: Response, origin: string): Promise<Response> => {
    const isRedirect = response.status >= 300 && response.status < 400;

    if (!isRedirect && response.status !== 203 && response.headers.get("content-type")?.startsWith("text/html") !== true) {
        return response;
    }

    const location = response.headers.get("location");

    await discard(response);

    if (
        isRedirect &&
        (location === null || (URL.canParse(location, origin) && new URL(location, origin).origin === origin && !location.includes("/_signin")))
    ) {
        throw new HostApiError("The host redirected the request", 0);
    }

    throw signInNeeded();
};

export interface AzureServer {
    /** The organization: `/acme`. */
    basePath: string;
    /** `https://dev.azure.com`. */
    origin: string;
}

type AskOptions = Omit<HostRequestOptions, "redirect"> & { version?: string };

const names = (address: string): { project: string; repository: string } | null => {
    const decoded = address.split("/").map((segment) => {
        try {
            return decodeURIComponent(segment);
        } catch {
            return "";
        }
    });
    const [project, repo] = decoded;
    const isName = (name: string | undefined): name is string =>
        name !== undefined && name.trim() !== "" && name.length <= NAME_MAX_CHARS && !UNSAFE_NAME.test(name) && !RESERVED_NAMES.has(name.toLowerCase());

    return decoded.length === 2 && isName(project) && isName(repo) ? { project, repository: repo } : null;
};

export const createAzureContext = ({ basePath, origin }: AzureServer) => {
    const webRoot = `${origin}${basePath}`;
    const server = serverAddressOf({ basePath, origin });
    const people = new WeakMap<HostRequest, Promise<Me>>();

    const ask = async (request: HostRequest, path: string, { query, version = API_VERSION, ...options }: AskOptions = {}): Promise<Response> =>
        await refuseSignIn(
            await request(`${basePath}${path}`, {
                ...options,
                query: { ...query, "api-version": version },
                ...((options.method ?? "GET") === "GET" && { redirect: "return" }),
            }),
            origin,
        );

    const read = async <T>(request: HostRequest, path: string, schema: z.ZodType<T>, options?: AskOptions): Promise<T> =>
        parse(schema, await readJson(await ask(request, path, options)));

    /** The rows of a list, which the host wraps in `value`. */
    const list = async <T>(request: HostRequest, path: string, schema: z.ZodType<T>, options?: AskOptions): Promise<T[]> => {
        const { value } = await read(request, path, z.object({ value: z.array(z.unknown()) }), options);

        return readable(schema, value);
    };

    /** A write whose answer has to be read: one that cannot be may have happened, so it is unconfirmed. */
    const write = async <T>(request: HostRequest, path: string, schema: z.ZodType<T>, what: string, options: AskOptions): Promise<T> => {
        const response = await ask(request, path, options);

        try {
            return parse(schema, await readJson(response));
        } catch {
            throw unconfirmed(what);
        }
    };

    const namesOf = (address: string): { project: string; repository: string } => {
        const path = pathOnServer(address, server);
        const found = path === null ? null : names(path);

        if (found === null) {
            throw new HostApiError("Not an Azure DevOps repository address", 404);
        }

        return found;
    };

    const addressOf = (project: string, repo: string): string => `${server}/${encodeURIComponent(project)}/${encodeURIComponent(repo)}`;

    /** `/<project>/_apis`, by the project's name or id. */
    const projectPath = (project: string): string => `/${encodeURIComponent(project)}/_apis`;

    const repoPath = (address: string): string => {
        const { project, repository } = namesOf(address);

        return `${projectPath(project)}/git/repositories/${encodeURIComponent(repository)}`;
    };

    const pullPath = (ref: PullRequestRef): string => {
        if (!Number.isSafeInteger(ref.number) || ref.number < 1) {
            throw new HostApiError("Not an Azure DevOps pull request address", 404);
        }

        return `${repoPath(ref.repository)}/pullRequests/${String(ref.number)}`;
    };

    const pullUrl = (project: string, repo: string, number: number): string =>
        `${webRoot}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${String(number)}`;

    return {
        addressOf,
        ask,
        buildUrl: (project: string, buildId: number): string => `${webRoot}/${encodeURIComponent(project)}/_build/results?buildId=${String(buildId)}`,
        list,
        namesOf,
        normalizeRepository: (input: string): string | null => {
            const path = pathOnServer(input.trim(), server);
            const found = path === null ? null : names(path);

            return found === null ? null : addressOf(found.project, found.repository);
        },
        origin,
        projectPath,
        pullPath,
        pullRequestUrl: (ref: PullRequestRef): string => {
            const { project, repository } = namesOf(ref.repository);

            return pullUrl(project, repository, ref.number);
        },
        pullUrl,
        read,
        /** The pushes of a pull request, oldest first. The host tracks a comment's lines from one to the next. */
        readIterations: async (request: HostRequest, ref: PullRequestRef): Promise<Iteration[]> => {
            const iterations = await list(request, `${pullPath(ref)}/iterations`, iterationSchema);

            return iterations.toSorted((left, right) => left.id - right.id);
        },
        /** Who the token belongs to, read once per requester. A failed read is not kept, so a retry asks again. */
        readMe: async (request: HostRequest): Promise<Me> => {
            const known = people.get(request);

            if (known) {
                return await known;
            }

            const asked = (async () => {
                const me = meOf(await readJson(await ask(request, CONNECTION_PATH, { version: CONNECTION_VERSION })));

                if (me === null) {
                    throw signInNeeded();
                }

                return me;
            })();

            people.set(request, asked);
            asked.catch(() => people.delete(request));

            return await asked;
        },
        readPull: async (request: HostRequest, ref: PullRequestRef): Promise<Pull> => await read(request, pullPath(ref), pullSchema),
        repoPath,
        webRoot,
        write,
    };
};

export type AzureContext = ReturnType<typeof createAzureContext>;
