import type { Plugin } from "vite";

/** One weight in a module of `@phosphor-icons/react/dist/defs`: an entry of its `Map`, from `["bold",` to its closing bracket. */
const UNUSED_WEIGHT_RE = /\n {2}\[\n {4}"(?:bold|duotone|light|thin)",[\s\S]*?\n {2}\],?/g;
const DEFINITION_RE = /@phosphor-icons\/react\/dist\/defs\/[^/]+\.es\.js/;

/**
 * Every Phosphor icon ships with six weights, and a bundler cannot tell that we draw two of them (`regular` and `fill`). This takes the other
 * four out of a build: about two thirds of an icon. To use another weight, take it out of the pattern.
 */
const phosphorWeights = (): Plugin => {
    return {
        apply: "build",
        name: "phosphor-weights",
        transform: {
            filter: { id: DEFINITION_RE },
            handler: (code) => {
                return { code: code.replaceAll(UNUSED_WEIGHT_RE, ""), map: null };
            },
        },
    };
};

export default phosphorWeights;
