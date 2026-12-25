/** The device window's channels about inference servers. `device/index.ts` admits that window alone; the site has none of these. */
import type { InferenceUseView } from "./host";
import type { InferenceRequest } from "./input";
import type { FoundView } from "./registry";

export const INFERENCE_CHANNEL = {
    find: "neore:inference-local:find",
    request: "neore:inference-local:request",
    view: "neore:inference-local:view",
} as const;

/** The site's one question about them, from the main window: which servers the person offers to their chats. No address, no key. */
export const CHAT_SERVERS_CHANNEL = "neore:inference:chat-servers";

/** Main → device window: a server or what it last said changed, read `view` again. */
export const INFERENCE_CHANGED = "neore:inference-local:changed";

type Flat<Request> = Request extends { change: infer Change }
    ? Change & Omit<Request, "change">
    : Request extends { server: infer Server }
      ? Omit<Request, "server"> & Server
      : Request;

/** What the window sends: one flat record, read by `input.ts`. */
export type InferenceMessage = Flat<InferenceRequest>;

export interface InferenceWindowApi {
    /** Searches this computer and its networks after a native question; `null` when declined. `id` names a server that no longer answers. */
    inferenceFind: (id?: string) => Promise<FoundView[] | null>;
    inferenceRequest: (message: InferenceMessage) => Promise<InferenceUseView>;
    inferenceView: () => Promise<InferenceUseView>;
    onInferenceChanged: (listener: () => void) => () => void;
}
