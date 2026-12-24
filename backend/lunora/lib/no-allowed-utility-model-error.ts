/**
 * Every utility model is refused by the user's model filter rules. The background step that asked for it is skipped
 * (or, for a gate, fails closed): content must not go to a model the user forbade.
 */
export class NoAllowedUtilityModelError extends Error {
    readonly code = "no-allowed-utility-model";

    constructor() {
        super("No background model is allowed by your model filter rules");
        this.name = "NoAllowedUtilityModelError";
    }
}
