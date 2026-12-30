import type { GatewayModel } from "@neore/ai/models";
import { resolveRetiredModelId } from "@neore/ai/models";

const findModelById = (models: GatewayModel[], modelId: string | undefined): GatewayModel | undefined => {
    if (!modelId) {
        return undefined;
    }

    // A saved id of a retired model is the model that now runs it, when the list has it.
    const id = resolveRetiredModelId(modelId);

    return models.find((m) => m.id === id) ?? models.find((m) => m.id === modelId);
};

export default findModelById;
