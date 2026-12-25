/**
 * Workflow runs GitHub holds back until a maintainer lets them start: a first-time contributor's change from a fork. The host
 * lists them for the head commit, and approving one starts it with the fork's code, so the caller holds it to the commit the
 * person looked at.
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { RunAwaitingApproval } from "../types";
import { GITHUB_WEB_ORIGIN } from "./github-address";

const RUNS_PAGE_SIZE = 100;
const RUN_ID = /^\d{1,20}$/u;

const runSchema = z.object({
    event: z.string().optional(),
    html_url: z.string().nullable().optional(),
    id: z.number(),
    name: z.string().nullable().optional(),
});

/** `repoPath`: `/repos/<owner>/<name>`, checked by the driver. */
export const listRunsAwaitingApproval = async (request: HostRequest, repoPath: string, headSha: string): Promise<RunAwaitingApproval[]> => {
    const { workflow_runs: runs } = parse(
        z.object({ workflow_runs: z.array(z.unknown()) }),
        await readJson(await request(`${repoPath}/actions/runs`, { query: { head_sha: headSha, per_page: RUNS_PAGE_SIZE, status: "action_required" } })),
    );

    return runs.flatMap((run) => {
        const { data } = runSchema.safeParse(run);

        return data === undefined
            ? []
            : [
                  {
                      id: String(data.id),
                      name: data.name ?? data.event ?? "",
                      url: data.html_url?.startsWith(`${GITHUB_WEB_ORIGIN}/`) ? data.html_url : null,
                  },
              ];
    });
};

export const approveRun = async (request: HostRequest, repoPath: string, runId: string): Promise<void> => {
    if (!RUN_ID.test(runId)) {
        throw new HostApiError("Not a run id", 404);
    }

    await discard(await request(`${repoPath}/actions/runs/${runId}/approve`, { method: "POST" }));
};
