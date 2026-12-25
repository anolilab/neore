/**
 * The branch policies of an Azure DevOps pull request, as the host judges them: one evaluation for each policy that applies.
 * Merging, the checks and the runs that wait for someone are all read from them.
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import type { AzureContext, Pull } from "./azure-context";
import { readable } from "./azure-context";

const EVALUATIONS_VERSION = "7.1-preview.1";
const EVALUATIONS_PAGE_SIZE = 100;
const MAX_EVALUATION_PAGES = 5;

/** The host's fixed ids of the policy kinds this tells apart. */
const POLICY_TYPES = {
    build: "0609b952-1397-4640-95ec-e00a01b2c241",
    commentResolution: "c6a1889d-b943-4856-b76f-9e46bb6b0df2",
    mergeStrategy: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab",
    minimumReviewers: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd",
    requiredReviewers: "fd2167ab-b0be-447a-8ec8-39368250530e",
    status: "cbdc66da-9728-4af8-aada-9a5a32e4a226",
    workItems: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e",
} as const;

const configSchema = z.object({
    isBlocking: z.boolean(),
    isDeleted: z.boolean().nullish(),
    isEnabled: z.boolean(),
    settings: z.record(z.string(), z.unknown()).nullish(),
    type: z.object({ displayName: z.string().nullish(), id: z.string() }),
});

const evaluationSchema = z.object({
    artifactId: z.string(),
    configuration: configSchema,
    // What the policy keeps for itself; a build policy names its build here.
    context: z.record(z.string(), z.unknown()).nullish(),
    evaluationId: z.string(),
    status: z.string(),
});

export type Evaluation = z.infer<typeof evaluationSchema>;

export const isPolicy = (policy: { type: { id: string } }, kind: keyof typeof POLICY_TYPES): boolean => policy.type.id.toLowerCase() === POLICY_TYPES[kind];

/** Policies a person settles in the conversation or on the pull request: they hold up a merge, but nothing runs for them. */
const HUMAN_POLICIES = ["commentResolution", "mergeStrategy", "minimumReviewers", "requiredReviewers", "workItems"] as const;

export const isAutomated = (policy: { type: { id: string } }): boolean => HUMAN_POLICIES.every((kind) => !isPolicy(policy, kind));

/** What the host files a pull request's evaluations under. */
const artifactOf = (projectId: string, number: number): string => `vstfs:///CodeReview/CodeReviewId/${projectId}/${String(number)}`;

export const createPolicyReads = (context: AzureContext) => {
    return {
        /** Whether the host guards a branch: Azure DevOps has no other mark of a protected one than a policy that has to be met. */
        isGuarded: async (request: HostRequest, pull: Pull, refName: string): Promise<boolean> => {
            const configurations = await context.list(request, `${context.projectPath(pull.repository.project.id)}/git/policy/configurations`, configSchema, {
                query: { refName, repositoryId: pull.repository.id },
            });

            return configurations.some((policy) => policy.isEnabled && policy.isBlocking && policy.isDeleted !== true);
        },
        listEvaluations: async (request: HostRequest, pull: Pull): Promise<Evaluation[]> => {
            const { id: projectId } = pull.repository.project;
            const evaluations: Evaluation[] = [];

            for (let page = 0; page < MAX_EVALUATION_PAGES; page += 1) {
                const { value } = await context.read(
                    request,
                    `${context.projectPath(projectId)}/policy/evaluations`,
                    z.object({ value: z.array(z.unknown()) }),
                    {
                        query: { $skip: page * EVALUATIONS_PAGE_SIZE, $top: EVALUATIONS_PAGE_SIZE, artifactId: artifactOf(projectId, pull.pullRequestId) },
                        version: EVALUATIONS_VERSION,
                    },
                );

                evaluations.push(...readable(evaluationSchema, value));

                if (value.length < EVALUATIONS_PAGE_SIZE) {
                    break;
                }
            }

            return evaluations.filter(({ configuration, status }) => configuration.isEnabled && configuration.isDeleted !== true && status !== "notApplicable");
        },
        /** The settings of every policy that limits how a pull request into `targetRefName` may be merged. */
        listMergeStrategies: async (request: HostRequest, pull: Pull): Promise<Record<string, unknown>[]> => {
            const configurations = await context.list(request, `${context.projectPath(pull.repository.project.id)}/git/policy/configurations`, configSchema, {
                query: { policyType: POLICY_TYPES.mergeStrategy, refName: pull.targetRefName, repositoryId: pull.repository.id },
            });

            return configurations.flatMap((policy) =>
                policy.isEnabled && policy.isDeleted !== true && isPolicy(policy, "mergeStrategy") ? [policy.settings ?? {}] : [],
            );
        },
        /** One evaluation, only when it is this pull request's. */
        readEvaluation: async (request: HostRequest, pull: Pull, evaluationId: string): Promise<Evaluation | null> => {
            const { id: projectId } = pull.repository.project;
            const evaluation = await context.read(
                request,
                `${context.projectPath(projectId)}/policy/evaluations/${encodeURIComponent(evaluationId)}`,
                evaluationSchema,
                { version: EVALUATIONS_VERSION },
            );

            return evaluation.artifactId.toLowerCase() === artifactOf(projectId, pull.pullRequestId).toLowerCase() ? evaluation : null;
        },
        /** Asks the host to judge a policy again, which for a build policy starts its build. */
        requeue: async (request: HostRequest, pull: Pull, evaluationId: string): Promise<void> => {
            await context.write(
                request,
                `${context.projectPath(pull.repository.project.id)}/policy/evaluations/${encodeURIComponent(evaluationId)}`,
                z.object({ evaluationId: z.string() }),
                "request to run a check",
                { method: "PATCH", version: EVALUATIONS_VERSION },
            );
        },
    };
};

export type AzurePolicies = ReturnType<typeof createPolicyReads>;
