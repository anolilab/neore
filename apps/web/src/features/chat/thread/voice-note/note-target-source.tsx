import { ANONYMOUS_FREE_MODEL } from "@neore/ai/constants";
import { resolveRetiredModelId } from "@neore/ai/models";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { MIN_COMPARISON_MODELS, useModelStore } from "@/features/chat/core/stores/model-store";
import type { NoteReach } from "@/features/chat/core/utils/voice-note";
import { useGroupChat } from "@/features/chat/group/use-group-chat";
import { useLocalModelTarget } from "@/features/local-models/hooks/use-local-model-turn";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useCRPC } from "@/lib/lunora/crpc";

export interface NoteTarget {
    /** The model the message goes to, where one is known. */
    modelName?: string;
    reach: NoteReach;
}

/** Until it is known. */
export const UNKNOWN_NOTE_TARGET: NoteTarget = { reach: "varies" };

interface NoteTargetSourceProps {
    /** The composer sends to several chats at once. */
    isFanOut: boolean;
    onChange: (target: NoteTarget) => void;
}

/**
 * Tells the composer what the model it sends to gets of a recording. It never promises too much: where the answer is not known it is
 * `varies`. A component, so its reads run only while the draft holds a note.
 */
const NoteTargetSource: FC<NoteTargetSourceProps> = ({ isFanOut, onChange }) => {
    const crpc = useCRPC();
    const { model, thread, threadId } = useChatThread();
    const { isAnonymous } = useIsAnonymous();
    // The model that runs, not the chat's first one: `model` follows a switch, and a guest's sends go to the free model (`/chat/start`).
    const runModel = resolveRetiredModelId(isAnonymous ? ANONYMOUS_FREE_MODEL : model);
    const modelDefinition = useFeatureFlaggedModels().find((entry) => entry.id === runModel);
    const isLocal = useLocalModelTarget(model) !== undefined;
    const isGroupChat = useGroupChat(threadId) !== null;
    const mode = useModelStore((state) => state.getComposerMode(threadId));
    const isAuto = useModelStore((state) => (threadId ? thread?.autoModel === true && !thread.activeAgent : state.pendingSettings?.autoModel === true));
    const isStateless = useModelStore((state) => (state.pendingSettings?.statelessMode ?? thread?.statelessMode) === true);
    const isComparison = useModelStore((state) => state.comparisonMode && state.selectedModelsForComparison.length >= MIN_COMPARISON_MODELS);
    const { data: saved } = useQuery(crpc.chat.sensitive_terms_store.getSensitiveTerms.queryOptions(isAnonymous ? skipToken : {}));

    const reachOf = (): NoteReach => {
        if (mode !== "text" || isLocal) {
            return "refused";
        }

        if (saved && saved.terms.length > 0) {
            return "terms";
        }

        if (isStateless) {
            return "stateless";
        }

        if (isFanOut || isComparison || isAuto || isGroupChat || thread?.botId || (!isAnonymous && saved === undefined)) {
            return "varies";
        }

        return modelDefinition?.supportsAudioInput === true ? "heard" : "transcript";
    };

    const reach = reachOf();
    const modelName = modelDefinition?.name;

    useEffect(() => {
        onChange({ modelName, reach });
    }, [modelName, onChange, reach]);

    return null;
};

export default NoteTargetSource;
