import type { AgentConfig } from "@neore/ai/providers";

/** What each kind of step does when a worker runs it (`run-step.ts`). */
import { DEFAULT_CHAT_MODEL, DEFAULT_TEXT_TO_TEXT_MODEL } from "@neore/ai/constants";
import { hasActiveFilters, MODEL_LOOKUP, type ModelFilterRules, resolveWorkflowModel } from "@neore/ai/models";
import { generateText, type LanguageModel } from "ai";
import { LunoraError } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx as ActionContext } from "../_generated/server";
import { backupFilterRejection } from "../chat/lib/backup-model";
import { GatewayLanguageModel } from "../chat/lib/gateway-language-model";
import { loadModelFilterRules, MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE, ModelFilterRulesUnavailableError } from "../chat/lib/model-filter-rules";
import { ORGANIZATION_MODEL_POLICY_MESSAGE, OrganizationModelPolicyError } from "../chat/lib/policy-space";
import { gatewayFetch, type ServiceFetch } from "../lib/services";
import { callModelFor } from "../chat/lib/sensitive-terms-read";
import { defaultModelUnderRules } from "../lib/utility-model";
import { type ExecutionContext, extractUrl, getLastOutput, getLastOutputAsString, type NodeExecutionResult, type WorkflowNode } from "./core";
import { INLINE_TYPES, WAITING_TYPES } from "./graph";
import { executeCodeNode } from "./code-step";
import { imageRequestArgs, runVideoNode, systemPromptFor, type VideoRunContext } from "./media-args";
import { imageCountOf, type MediaCharge, withMediaCharge } from "./media-billing";
import { videoKindOf } from "./video-inputs";
import { MAX_LENGTH } from "../lib/validators";

// ============================================================================
// AI Node Executor
// ============================================================================

let _agentsPromise: Promise<Record<string, AgentConfig>> | undefined;

const getAgents = (): Promise<Record<string, AgentConfig>> => {
    if (!_agentsPromise) {
        _agentsPromise = import("@neore/ai/providers").then(({ buildAgents }) => buildAgents());
    }

    return _agentsPromise;
};

/**
 * Whether `modelId` runs only behind the LLM gateway (Workers AI, on the gateway's `AI` binding). Such a model has
 * no provider SDK the backend could call, so a node reaches it through the gateway binding.
 */
const runsOnGatewayOnly = (modelId: string): boolean => MODEL_LOOKUP.get(modelId)?.provider === "cloudflare";

interface GatewayTextRequest {
    maxTokens?: number;
    modelId: string;
    /** The run account's organization, charged for the call like every other node (`resolveRunAccount`). */
    orgId?: string;
    prompt: string;
    system?: string;
    temperature?: number;
    userId: string;
}

/** How long one node's generation may take on the gateway before the node fails. */
const GATEWAY_NODE_TIMEOUT_MS = 5 * 60_000;

/**
 * Generates a node's text on a gateway-only model, metered to the user who runs the workflow. The runner's model
 * filters go with the call, read fail-closed (`loadModelFilterRules`), so the gateway refuses a model they exclude:
 * the node named this model, so nothing stands in for it.
 */
const generateOnGateway = async (ctx: Pick<ActionContext, "runQuery">, gateway: ServiceFetch, request: GatewayTextRequest) => {
    if (request.prompt.length > MAX_LENGTH.document || (request.system?.length ?? 0) > MAX_LENGTH.document) {
        throw new LunoraError("BAD_REQUEST", "This node's prompt is too long to send to the model.");
    }

    const definition = MODEL_LOOKUP.get(request.modelId)!;
    const rules = await loadModelFilterRules(ctx, request.userId, { organizationId: request.orgId ?? null });

    return await generateText({
        abortSignal: AbortSignal.timeout(GATEWAY_NODE_TIMEOUT_MS),
        maxOutputTokens: request.maxTokens,
        model: await callModelFor(
            ctx,
            request.userId,
            new GatewayLanguageModel({
                gateway,
                modelApiId: definition.modelApiId,
                modelFilterRules: hasActiveFilters(rules) ? rules : undefined,
                modelId: definition.id,
                orgId: request.orgId,
                provider: definition.provider,
                userId: request.userId,
            }),
        ),
        prompt: request.prompt,
        system: request.system,
        temperature: request.temperature,
    });
};

/**
 * Why the runner's model filters exclude the model a node names, or `undefined` when they allow it. A node on a
 * provider's own SDK never passes the gateway, which is where the filters are otherwise enforced, so it is checked
 * here before the call. Read fail-closed (`loadModelFilterRules`).
 */
export const directModelRefusal = async (
    ctx: Pick<ActionContext, "runQuery">,
    userId: string,
    orgId: string | undefined,
    modelId: string,
): Promise<string | undefined> => refusalUnder(await loadModelFilterRules(ctx, userId, { organizationId: orgId ?? null }), modelId);

/** Why `rules` exclude `modelId`, or `undefined` when they allow it. An id the registry does not know cannot be checked, so it is refused while any rule is active. */
const refusalUnder = (rules: ModelFilterRules, modelId: string): string | undefined => {
    const definition = MODEL_LOOKUP.get(modelId);

    if (!definition && hasActiveFilters(rules)) {
        return `Your model settings cannot be checked against this node's model ("${modelId}"). Pick a listed model.`;
    }

    const refusal = definition ? backupFilterRejection(definition, rules) : null;

    return refusal === null ? undefined : `Your model settings exclude this node's model. ${refusal}`;
};

/** The model an AI node runs on when it names none, unless the runner's rules exclude it ({@link aiNodeModel}). */
export const AI_NODE_DEFAULT_MODEL = DEFAULT_TEXT_TO_TEXT_MODEL;

/**
 * The model an AI node runs on: the one it names, else the default, moved to the first fallback the runner's rules
 * allow when they exclude it (`defaultModelUnderRules`), as a chat on the default model would be. Read fail-closed.
 */
const aiNodeModel = async (ctx: Pick<ActionContext, "runQuery">, userId: string, orgId: string | undefined, model: string | undefined): Promise<string> =>
    model ?? defaultModelUnderRules(AI_NODE_DEFAULT_MODEL, await loadModelFilterRules(ctx, userId, { organizationId: orgId ?? null }));

/** The most output tokens a node may ask for. */
const MAX_NODE_OUTPUT_TOKENS = 32_768;

/** A node's `maxTokens` as a model call takes it: a positive integer, capped; anything else leaves the model's own limit. */
export const nodeMaxTokens = (maxTokens: number | undefined): number | undefined =>
    maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, MAX_NODE_OUTPUT_TOKENS) : undefined;

/**
 * Why the runner's model filters exclude the model of any AI node in the graph, one line per refused model. Checked
 * before the first node runs, with the media checks (`workflowRunErrors`), so a run that cannot finish never bills
 * an earlier clip or image. Read fail-closed (`loadModelFilterRules`). The per-node checks stay: the rules may change
 * while a long run is in flight.
 */
export const workflowModelRefusals = async (
    ctx: Pick<ActionContext, "runQuery">,
    userId: string,
    orgId: string | undefined,
    nodes: ReadonlyArray<WorkflowNode>,
): Promise<string[]> => {
    const defaults: Readonly<Record<string, string>> = { agent: DEFAULT_CHAT_MODEL, ai: AI_NODE_DEFAULT_MODEL };
    const aiNodes = nodes.filter((node) => Object.hasOwn(defaults, node.type));

    if (aiNodes.length === 0) {
        return [];
    }

    let rules: ModelFilterRules;

    try {
        rules = await loadModelFilterRules(ctx, userId, { organizationId: orgId ?? null });
    } catch (error) {
        if (error instanceof OrganizationModelPolicyError) {
            return [ORGANIZATION_MODEL_POLICY_MESSAGE];
        }

        if (error instanceof ModelFilterRulesUnavailableError) {
            return [MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE];
        }

        throw error;
    }

    const models = new Set(
        aiNodes.map((node) => (node.data as { model?: string }).model ?? defaultModelUnderRules(defaults[node.type] ?? AI_NODE_DEFAULT_MODEL, rules)),
    );

    return [...models].flatMap((model) => {
        const refusal = refusalUnder(rules, model);

        return refusal === undefined ? [] : [refusal];
    });
};

/**
 * Execute an AI node using the agent system.
 */
const executeAINode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    run: { ctx: Pick<ActionContext, "runQuery">; gateway: ServiceFetch; orgId?: string; userId: string },
    userProviderKeys?: Record<string, string>,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        maxTokens?: number;
        model?: string;
        systemPrompt?: string;
        temperature?: number;
    };

    const prompt = getLastOutputAsString(context);

    if (!prompt) {
        return { error: "No input provided to AI node", success: false };
    }

    try {
        const modelId = await aiNodeModel(run.ctx, run.userId, run.orgId, data.model);

        if (runsOnGatewayOnly(modelId)) {
            const result = await generateOnGateway(run.ctx, run.gateway, {
                maxTokens: nodeMaxTokens(data.maxTokens),
                modelId,
                orgId: run.orgId,
                prompt,
                system: systemPromptFor(node, context),
                temperature: data.temperature,
                userId: run.userId,
            });
            const promptTokens = result.usage.inputTokens ?? 0;
            const completionTokens = result.usage.outputTokens ?? 0;

            return { output: result.text, success: true, usage: { completionTokens, promptTokens, totalTokens: promptTokens + completionTokens } };
        }

        const refusal = await directModelRefusal(run.ctx, run.userId, run.orgId, modelId);

        if (refusal) {
            return { error: refusal, success: false };
        }

        const agents = await getAgents();
        const agent = agents[modelId];

        if (!agent) {
            return { error: `Unknown model: ${modelId}`, success: false };
        }

        let languageModel = agent.chat;

        if (!languageModel) {
            return { error: `Model ${modelId} is not a text model`, success: false };
        }

        // BYOK support
        if (userProviderKeys) {
            const { buildDynamicAgent } = await import("@neore/ai/providers");
            const dynamicConfig = await buildDynamicAgent(modelId, userProviderKeys);

            if (dynamicConfig?.chat) {
                languageModel = dynamicConfig.chat as LanguageModel;
            }
        }

        const result = await generateText({
            maxOutputTokens: nodeMaxTokens(data.maxTokens),
            model: await callModelFor(run.ctx, run.userId, languageModel),
            prompt,
            system: systemPromptFor(node, context),
            temperature: data.temperature,
        });

        return {
            output: result.text,
            success: true,
            usage: result.usage
                ? {
                      completionTokens: result.usage.outputTokens ?? 0,
                      promptTokens: result.usage.inputTokens ?? 0,
                      totalTokens: (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0),
                  }
                : undefined,
        };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "AI execution failed",
            success: false,
        };
    }
};

// ============================================================================
// Media Node Executors (require ActionContext)
// ============================================================================

/**
 * Image node that generates from a prompt. One that holds a picture runs inline (`graph.ts`).
 *
 * The prompt is taken from the upstream node's output when there is one, so a
 * text node feeding an image node works without wiring it explicitly; the node's
 * own `prompt` is the fallback.
 */
const executeImageNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        aspectRatio?: string;
        model?: string;
        numImages?: number;
        prompt?: string;
    };

    const { prompt, referenceImages } = imageRequestArgs(node, context);

    if (!prompt) {
        return { error: "No prompt provided for image generation", success: false };
    }

    const count = imageCountOf(data.numImages);

    try {
        await charge(count);
        const result = await actionContext.runAction(internal.chat.functions.generateImage, {
            imageSize: data.aspectRatio ?? "1:1",
            model: resolveWorkflowModel("image", data.model),
            numImages: count,
            organizationId: context.orgId ?? null,
            prompt,
            threadId: "workflow",
            userId,
            ...(referenceImages.length > 0 && { referenceImages }),
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Image generation failed",
            success: false,
        };
    }
};

/**
 * Execute an image-to-image node.
 */
const executeImg2ImgNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        model?: string;
        negativePrompt?: string;
        prompt?: string;
        strength?: number;
    };

    const inputValue = getLastOutput(context);
    const imageUrl = extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for image-to-image", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateImg2Img, {
            imageUrl,
            model: resolveWorkflowModel("img2img", data.model),
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            prompt: data.prompt,
            strength: data.strength ?? 0.75,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Image-to-image transformation failed",
            success: false,
        };
    }
};

/** Upscale node: enlarges the upstream image and returns the new URL. */
const executeUpscaleNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        enhanceDetails?: boolean;
        enhanceFace?: boolean;
        model?: string;
        scale?: number;
    };

    const inputValue = getLastOutput(context);
    const imageUrl = extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for upscale", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateUpscale, {
            enhanceDetails: data.enhanceDetails ?? true,
            enhanceFace: data.enhanceFace ?? false,
            imageUrl,
            model: resolveWorkflowModel("upscale", data.model),
            organizationId: context.orgId ?? null,
            scale: data.scale ?? 2,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Image upscale failed",
            success: false,
        };
    }
};

/** Inpaint node: repaints the masked region of the upstream image from a prompt. */
const executeInpaintNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        maskUrl?: string;
        model?: string;
        negativePrompt?: string;
        prompt: string;
    };

    const inputValue = getLastOutput(context);
    const imageUrl = extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for inpaint", success: false };
    }

    // Mask can come from node data or from a previous node
    let { maskUrl } = data;

    if (!maskUrl && typeof inputValue === "object" && inputValue !== null) {
        maskUrl = (inputValue as { maskUrl?: string }).maskUrl as string;
    }

    if (!maskUrl) {
        return { error: "No mask provided for inpaint", success: false };
    }

    if (!data.prompt) {
        return { error: "No prompt provided for inpaint", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateInpaint, {
            imageUrl,
            maskUrl,
            model: resolveWorkflowModel("inpaint", data.model),
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            prompt: data.prompt,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Image inpaint failed",
            success: false,
        };
    }
};

/**
 * Execute a character reference node (IP-Adapter).
 */
const executeCharacterRefNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        mode?: "face" | "style" | "composition";
        model?: string;
        negativePrompt?: string;
        prompt?: string;
        referenceImages?: string[];
        strength?: number;
    };

    // Get reference images from node data or from previous node output
    let referenceImages = data.referenceImages ?? [];
    const inputValue = getLastOutput(context);

    // If no reference images in node, try to extract from input
    if (referenceImages.length === 0) {
        const inputUrl = extractUrl(inputValue, "imageUrl");

        if (inputUrl) {
            referenceImages = [inputUrl];
        }
    }

    if (referenceImages.length === 0) {
        return { error: "No reference images provided", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateCharacterRef, {
            mode: data.mode ?? "face",
            model: data.model,
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            prompt: data.prompt,
            referenceImages,
            strength: data.strength ?? 0.8,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Character reference generation failed",
            success: false,
        };
    }
};

/**
 * Execute a style reference node.
 */
const executeStyleRefNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        contentImageUrl?: string;
        model?: string;
        negativePrompt?: string;
        preserveContent?: boolean;
        prompt?: string;
        strength?: number;
        styleImageUrl?: string;
    };

    // Get style image from node data or from previous node output
    let { styleImageUrl } = data;
    const inputValue = getLastOutput(context);

    // If no style image in node, try to extract from input
    if (!styleImageUrl) {
        styleImageUrl = extractUrl(inputValue, "imageUrl");
    }

    if (!styleImageUrl) {
        return { error: "No style image provided", success: false };
    }

    // Content image is optional - can come from node data or input
    let { contentImageUrl } = data;

    if (!contentImageUrl && typeof inputValue === "object" && inputValue !== null) {
        contentImageUrl = (inputValue as { contentImageUrl?: string }).contentImageUrl;
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateStyleRef, {
            contentImageUrl,
            model: data.model,
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            preserveContent: data.preserveContent ?? true,
            prompt: data.prompt,
            strength: data.strength ?? 0.8,
            styleImageUrl,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Style reference generation failed",
            success: false,
        };
    }
};

/**
 * Execute a parallel compare node - run same prompt through multiple models.
 */
const executeParallelCompareNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        aspectRatio?: string;
        models?: string[];
        negativePrompt?: string;
        prompt?: string;
    };

    // Get prompt from node data or from previous node output
    const inputValue = getLastOutput(context);
    const prompt = data.prompt ?? (typeof inputValue === "string" ? inputValue : "");

    if (!prompt) {
        return { error: "No prompt provided for parallel comparison", success: false };
    }

    const models = data.models ?? [];

    if (models.length < 2) {
        return { error: "At least 2 models required for comparison", success: false };
    }

    try {
        await charge(models.length);
        const result = await actionContext.runAction(internal.chat.functions.generateParallelCompare, {
            aspectRatio: data.aspectRatio,
            models,
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            prompt,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Parallel comparison failed",
            success: false,
        };
    }
};

/**
 * Execute a video node, text-to-video or image-to-video. `runVideoNode` does the checks, the billed run
 * and the charge; this only reports a failure as a node error.
 */
const executeVideoNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: VideoRunContext,
    userId: string,
): Promise<NodeExecutionResult> => {
    try {
        const { output } = await runVideoNode(node, context, actionContext, userId);

        return { output, success: true };
    } catch (error) {
        const fallback = videoKindOf(node) === "imageToVideo" ? "Image-to-video generation failed" : "Video generation failed";

        return { error: error instanceof Error ? error.message : fallback, success: false };
    }
};

/**
 * Execute an audio node (text-to-speech).
 */
const executeAudioNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        model?: string;
        text?: string;
        voice?: string;
    };

    const inputValue = getLastOutput(context);
    const text = data.text ?? (typeof inputValue === "string" ? inputValue : "");

    if (!text) {
        return { error: "No text provided for audio generation", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateAudio, {
            model: resolveWorkflowModel("tts", data.model),
            organizationId: context.orgId ?? null,
            prompt: text,
            threadId: "workflow",
            userId,
            voice: data.voice,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Audio generation failed",
            success: false,
        };
    }
};

/**
 * Execute a transcription node (speech-to-text).
 */
const executeTranscriptionNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        language?: string;
        model?: string;
    };

    const inputValue = getLastOutput(context);

    if (!inputValue) {
        return { error: "No audio input provided for transcription", success: false };
    }

    const audioUrl = extractUrl(inputValue, "audioUrl");

    if (!audioUrl) {
        return { error: "No audio URL found in input", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateTranscription, {
            audioUrl,
            language: data.language,
            model: resolveWorkflowModel("transcription", data.model),
            organizationId: context.orgId ?? null,
            threadId: "workflow",
            userId,
        });

        return { output: result.text, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Transcription failed",
            success: false,
        };
    }
};

/**
 * Execute an outpaint node - expand image canvas.
 */
const executeOutpaintNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        expandDirection: string;
        expandPixels?: number;
        model?: string;
        negativePrompt?: string;
        prompt?: string;
    };

    const inputValue = getLastOutput(context);
    const imageUrl = extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for outpaint", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateOutpaint, {
            expandDirection: data.expandDirection ?? "all",
            expandPixels: data.expandPixels,
            imageUrl,
            model: data.model,
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            prompt: data.prompt,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Outpaint failed",
            success: false,
        };
    }
};

/**
 * Execute a background removal node.
 */
const executeBackgroundRemovalNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        backgroundColor?: string;
        model?: string;
        outputFormat?: string;
        refineMask?: boolean;
    };

    const inputValue = getLastOutput(context);
    const imageUrl = extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for background removal", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateBackgroundRemoval, {
            backgroundColor: data.backgroundColor,
            imageUrl,
            model: data.model,
            organizationId: context.orgId ?? null,
            outputFormat: data.outputFormat,
            refineMask: data.refineMask,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Background removal failed",
            success: false,
        };
    }
};

/**
 * Execute an object editor node - remove or add objects.
 */
const executeObjectEditorNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        maskUrl?: string;
        mode: "remove" | "add";
        model?: string;
        negativePrompt?: string;
        prompt?: string;
    };

    const inputValue = getLastOutput(context);
    const imageUrl = extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for object editing", success: false };
    }

    let { maskUrl } = data;

    if (!maskUrl && typeof inputValue === "object" && inputValue !== null) {
        maskUrl = (inputValue as { maskUrl?: string }).maskUrl as string;
    }

    if (!maskUrl) {
        return { error: "No mask provided for object editing", success: false };
    }

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateObjectEdit, {
            imageUrl,
            maskUrl,
            mode: data.mode ?? "remove",
            model: resolveWorkflowModel(data.mode === "add" ? "inpaint" : "objectRemove", data.model),
            negativePrompt: data.negativePrompt,
            organizationId: context.orgId ?? null,
            prompt: data.prompt,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Object editing failed",
            success: false,
        };
    }
};

/**
 * Execute a ControlNet node - guided image generation.
 */
const executeControlNetNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: ActionContext,
    userId: string,
    charge: MediaCharge,
): Promise<NodeExecutionResult> => {
    const data = node.data as {
        controlType: string;
        endPercent?: number;
        model?: string;
        preprocessor?: string;
        referenceImageUrl?: string;
        startPercent?: number;
        strength?: number;
    };

    // Get the control image from input or node data
    const inputValue = getLastOutput(context);
    const imageUrl = data.referenceImageUrl ?? extractUrl(inputValue, "imageUrl");

    if (!imageUrl) {
        return { error: "No image input provided for ControlNet", success: false };
    }

    // ControlNet also needs a prompt - get from the input text or a connected text node
    const prompt = typeof inputValue === "string" ? inputValue : undefined;

    try {
        await charge(1);
        const result = await actionContext.runAction(internal.chat.functions.generateControlNet, {
            controlType: data.controlType ?? "pose",
            endPercent: data.endPercent,
            imageUrl,
            model: resolveWorkflowModel("controlnet", data.model),
            organizationId: context.orgId ?? null,
            preprocessor: data.preprocessor,
            prompt,
            startPercent: data.startPercent,
            strength: data.strength,
            threadId: "workflow",
            userId,
        });

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "ControlNet generation failed",
            success: false,
        };
    }
};

/** The steps that call a paid image or audio model, each run with its charge (`media-billing.ts`). */
const MEDIA_EXECUTORS: Record<
    string,
    (node: WorkflowNode, context: ExecutionContext, actionContext: ActionContext, userId: string, charge: MediaCharge) => Promise<NodeExecutionResult>
> = {
    audio: executeAudioNode,
    "background-removal": executeBackgroundRemovalNode,
    "character-ref": executeCharacterRefNode,
    controlnet: executeControlNetNode,
    image: executeImageNode,
    img2img: executeImg2ImgNode,
    inpaint: executeInpaintNode,
    "object-editor": executeObjectEditorNode,
    outpaint: executeOutpaintNode,
    "parallel-compare": executeParallelCompareNode,
    "style-ref": executeStyleRefNode,
    transcription: executeTranscriptionNode,
    upscale: executeUpscaleNode,
};

/** Every step type a run knows: the ones a worker runs here, and the ones that run in the transaction that reaches them (`graph.ts`). */
export const STEP_TYPES: ReadonlySet<string> = new Set([
    ...INLINE_TYPES,
    ...WAITING_TYPES,
    ...Object.keys(MEDIA_EXECUTORS),
    "agent",
    "ai",
    "code",
    "image-to-video",
    "video",
]);

/** Runs one claimed step. A failure is an answer, not an exception, except where a paid call's own code throws. */
export const runNode = async (actionContext: ActionContext, node: WorkflowNode, context: ExecutionContext, userId: string): Promise<NodeExecutionResult> => {
    const executeMedia = Object.hasOwn(MEDIA_EXECUTORS, node.type) ? MEDIA_EXECUTORS[node.type] : undefined;

    if (executeMedia) {
        return await withMediaCharge(actionContext, context, node, userId, async (charge) => await executeMedia(node, context, actionContext, userId, charge));
    }

    switch (node.type) {
        case "ai": {
            const userProviderKeys = await actionContext.runQuery(internal.auth.functions.getDecryptedProviderKeysQuery, { userId });

            return await executeAINode(
                node,
                context,
                { ctx: actionContext, gateway: gatewayFetch(actionContext), orgId: context.orgId, userId },
                userProviderKeys ?? undefined,
            );
        }
        case "code": {
            return await executeCodeNode(node, context, actionContext, userId);
        }
        case "image-to-video":
        case "video": {
            return await executeVideoNode(node, context, actionContext, userId);
        }
        default: {
            return { error: `Unknown node type: ${node.type}`, success: false };
        }
    }
};
