/**
 * The last request a run made to its model, and the answer: exactly what was sent, after every step hook, compression and mask. A call
 * that continues it reads the provider's prompt cache (`tasks/warm-compaction.ts`), which only an unchanged request can.
 */
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3GenerateResult } from "@ai-sdk/provider";

export interface ModelRequest {
    answer: LanguageModelV3GenerateResult;
    /** When the answer was back, which is when the provider last used the cached request. */
    at: number;
    /** The model that answered, without its backups: a backup holds none of the cached request. */
    model: LanguageModelV3;
    options: LanguageModelV3CallOptions;
}

export class LastModelRequest {
    private latest: ModelRequest | undefined;

    /** `undefined` before the first answer, and once a call failed or a backup took the run over: nothing is cached for the model then. */
    get(): ModelRequest | undefined {
        return this.latest;
    }

    /** `model`, with its answered `doGenerate` calls recorded. */
    record(model: LanguageModelV3): LanguageModelV3 {
        return {
            doGenerate: async (options) => {
                this.latest = undefined;

                const answer = await model.doGenerate(options);

                this.latest = { answer, at: Date.now(), model, options };

                return answer;
            },
            doStream: async (options) => await model.doStream(options),
            modelId: model.modelId,
            provider: model.provider,
            specificationVersion: "v3",
            get supportedUrls() {
                return model.supportedUrls;
            },
        };
    }
}
