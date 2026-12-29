/**
 * Which sign-in methods another device may start on this computer. Only a method known to send the person a link to finish on the
 * provider's own page: a method that opens a browser on this computer, or a terminal login, is finished here, and nothing tells those
 * apart from a link method before the agent runs, so the list is fixed in the code and keyed by the agent's own name (`agentInfo.name`)
 * and the method's id. That name is the agent's to choose: the Codex adapter gives its npm package, not its command. An agent that is
 * not listed, or a method that is not, is refused on a remote start.
 *
 * The core keeps the method ids of the same table (`packages/device-core/src/acp_auth.rs`, `REMOTE_METHOD_IDS`) and refuses any other
 * before this code hears of the call; `packages/device-core/tests/common/remote_sign_in.json` pins the two together.
 */

/** `agentInfo.name` → the ids of its methods that send a link. */
export const REMOTE_SIGN_IN_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([["@agentclientprotocol/codex-acp", new Set(["chat-gpt-device-code"])]]);

export type RemoteMethods = ReadonlyMap<string, ReadonlySet<string>>;

/** Whether the agent called `agentName` sends a link for its method `methodId`, so another device may start it. */
export const isRemoteMethod = (agentName: string, methodId: string, table: RemoteMethods = REMOTE_SIGN_IN_METHODS): boolean => table.get(agentName)?.has(methodId) === true;
