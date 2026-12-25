import z from "zod/v4";
import { MEDIA_DEFAULT_MODELS } from "@neore/ai/models";

import { internal } from "../../_generated/internal";

/**
 * Image Generation Tool
 * Generates images from text descriptions using FAL.ai
 */
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { toolsLogger } from "../../lib/logger";
import { type ImageQuotaCode, takeImageQuota } from "./image-quota";

const imageGenerationTool = createTool<
    {
        aspectRatio?: string;
        model?: string;
        negativePrompt?: string;
        numImages?: number;
        prompt: string;
        referenceImages?: string[];
        seed?: number;
    },
    {
        code?: ImageQuotaCode;
        error?: string;
        images: {
            model: string;
            prompt: string;
            url: string;
        }[];
    },
    ToolContext
>({
    description: `Generate images from text descriptions using AI.
Available models include:
- FAL.ai: fal-ai/recraft/v3/text-to-image (default), fal-ai/nano-banana, fal-ai/flux-pro (premium: needs a Pro plan; a free user is refused it)
- Google: google/gemini-2.5-flash-image (via OpenRouter)
- More providers supported - check model registry
Supports aspect ratios: auto, 1:1, 16:9, 9:16, 4:3, 3:4, 2:3, 3:2, 2:1, 1:2, 19.5:9, 9:19.5, 20:9, 9:20, 21:9.
Use 'auto' to automatically match input image's aspect ratio. Premium users can generate up to 4 images at once. Before several, checkLimits says how many are left today, if you have it.`,
    execute: async (context, input) => {
        const { aspectRatio = "1:1", model = MEDIA_DEFAULT_MODELS.image, numImages: numberImages = 1, prompt } = input;

        if (!context.userId) {
            return { error: "Authentication required", images: [] };
        }

        // The schema asks for a whole number; a fraction is refused here too, before the allowance is touched.
        if (!Number.isSafeInteger(numberImages)) {
            return { error: "numImages must be a whole number", images: [] };
        }

        // The same daily image allowance `/chat/media` charges, one unit per image, before the provider call.
        const quota = await takeImageQuota(context, context.userId, numberImages);

        if (!quota.ok) {
            return { code: quota.code, error: quota.message, images: [] };
        }

        toolsLogger.debug(`[IMAGE_GEN] Generating ${numberImages} image(s) with ${model}: ${prompt.slice(0, 50)}...`);

        try {
            // Call internal action to handle generation
            const result = await context.runAction(internal.chat.functions.generateImage, {
                imageSize: aspectRatio, // Map aspectRatio to imageSize parameter
                model,
                negativePrompt: input.negativePrompt,
                numImages: numberImages,
                // The run's space (set by the server): an unfiled chat is held to the organization the run started in.
                ...(context.organizationId && { policyOrganizationId: context.organizationId }),
                prompt,
                referenceImages: input.referenceImages,
                seed: input.seed,
                threadId: context.threadId!,
                userId: context.userId!,
            });

            toolsLogger.debug(`[IMAGE_GEN] Generated ${result.assets.length} images`);

            return {
                images: result.assets.map((asset) => {
                    return {
                        model: result.modelId,
                        prompt: result.prompt,
                        url: asset.imageUrl,
                    };
                }),
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);

            toolsLogger.error(`[IMAGE_GEN] Generation failed: ${errorMessage}`);

            return {
                error: errorMessage,
                images: [],
            };
        }
    },
    inputSchema: z
        .object({
            aspectRatio: z
                .enum(["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "21:9"])
                .optional()
                .default("1:1")
                .meta({ description: "Image aspect ratio" }),
            model: z
                .string()
                .optional()
                .default(MEDIA_DEFAULT_MODELS.image)
                .meta({ description: "AI model to use (e.g., fal-ai/recraft/v3/text-to-image, google/gemini-2.5-flash-image)" }),
            negativePrompt: z.string().optional().meta({ description: "What to avoid in the image" }),
            numImages: z.int().min(1).max(4).optional().default(1).meta({ description: "Number of images to generate (a whole number, 1-4)" }),
            prompt: z.string().min(1).max(2000).meta({ description: "Detailed image description" }),
            referenceImages: z.array(z.url()).max(4).optional().meta({
                description:
                    "Ordered list of reference image URLs for multi-ref-capable models (Nano-Banana, FLUX Redux, IP-Adapter, etc.). Per-model cap defined in MODEL_REGISTRY.maxReferenceImages.",
            }),
            seed: z.number().optional().meta({ description: "Random seed for reproducibility" }),
        })
        .strict(),
    title: "Image Generation",
});

export default imageGenerationTool;
