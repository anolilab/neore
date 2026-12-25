import type { ModelCatalogEntry } from "@neore/ai/models";

/** Where the makers' own logos say something else than the catalogue. */
const LOGO_NAMES: Record<string, string> = { Moonshot: "Kimi", "Moonshot AI": "Kimi" };

export interface Maker {
    models: ModelCatalogEntry[];
    name: string;
}

/** The model makers of these models, each with its models, in the order they first appear. */
export const groupByMaker = (models: ReadonlyArray<ModelCatalogEntry>): Maker[] => {
    const makers = new Map<string, Maker>();

    for (const model of models) {
        // The catalogue spells one maker two ways: Z.AI and Z.ai.
        const key = model.provider.toLowerCase();
        const maker = makers.get(key) ?? { models: [], name: LOGO_NAMES[model.provider] ?? model.provider };

        maker.models.push(model);
        makers.set(key, maker);
    }

    return [...makers.values()];
};
