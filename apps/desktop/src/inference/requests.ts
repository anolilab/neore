import type { InferenceHost, InferenceUseView } from "./host";
import type { InferenceRequest } from "./input";
import type { RequestLog } from "./log";
import type { InferenceServers } from "./registry";

/** Carries out one change the device window asked for, and answers with the list as it is then. */
export const handleInferenceRequest = async (
    { host, log, servers }: { host: InferenceHost; log: RequestLog; servers: InferenceServers },
    request: InferenceRequest,
): Promise<InferenceUseView> => {
    switch (request.action) {
        case "add": {
            await servers.add(request.server);
            break;
        }
        case "agents": {
            host.links.setEnabled(request.enabled);
            break;
        }
        case "chats": {
            servers.setChats(request.enabled);
            break;
        }
        case "enable": {
            servers.setEnabled(request.enabled);
            break;
        }
        case "link": {
            await host.links.link(request.agentKey, request.id, request.model);
            break;
        }
        case "refresh": {
            await servers.refresh(request.id);
            break;
        }
        case "remove": {
            servers.remove(request.id);
            log.forget(request.id);
            host.links.forget(request.id);
            break;
        }
        case "unlink": {
            host.links.unlink(request.agentKey);
            break;
        }
        default: {
            await servers.update(request.id, request.change);
        }
    }

    await host.sync();

    return host.view();
};
