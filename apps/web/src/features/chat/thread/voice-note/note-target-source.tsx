import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import useModelInfo from "@/features/chat/core/hooks/use-model-info";
import { MIN_COMPARISON_MODELS, useModelStore } from "@/features/chat/core/stores/model-store";
import type { NoteReach } from "@/features/chat/core/utils/voice-note";
import { useGroupChat } from "@/features/chat/group/use-group-chat";
import { useLocalModelTarget } from "@/features/local-models/hooks/use-local-model-turn";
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
    const { modelDefinition } = useModelInfo(threadId);
    const isLocal = useLocalModelTarget(model) !== undefined;
    const isGroupChat = useGroupChat(threadId) !== null;
    const mode = useModelStore((state) => state.getComposerMode(threadId));
    const isAuto = useModelStore((state) => (threadId ? thread?.autoModel === true && !thread.activeAgent : state.pendingSettings?.autoModel === true));
    const isComparison = useModelStore((state) => state.comparisonMode && state.selectedModelsForComparison.length >= MIN_COMPARISON_MODELS);
    const { data: saved } = useQuery(crpc.chat.sensitive_terms_store.getSensitiveTerms.queryOptions(isAnonymous ? skipToken : {}));

    const reachOf = (): NoteReach => {
        if (mode !== "text" || isLocal) {
            return "refused";
        }

        if (saved && saved.terms.length > 0) {
            return "terms";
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
