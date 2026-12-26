import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

import { EFFORT_MAX, EFFORT_MIN } from "@/features/chat/model-settings/reasoning-effort-steps";

import type { PromptSettingsProblem } from "./prompt-validation";

/** The reader's words for why a prompt's settings do not fit its model. */
const promptSettingsMessage = (problem: PromptSettingsProblem, i18n: I18n): string => {
    switch (problem.kind) {
        case "effortOutOfRange": {
            return i18n._(msg`The reasoning effort must be between ${EFFORT_MIN} and ${EFFORT_MAX}.`);
        }
        case "effortUnsupported": {
            const { model } = problem;

            return i18n._(msg`The model “${model}” does not support a reasoning effort.`);
        }
        case "featureUnsupported": {
            const { feature, model } = problem;

            return i18n._(msg`The model “${model}” does not support the feature “${feature}”.`);
        }
        default: {
            const { model } = problem;

            return i18n._(msg`The model “${model}” is no longer available. Pick another.`);
        }
    }
};

export default promptSettingsMessage;
