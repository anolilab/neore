/**
 * Inference servers on the person's network: the switch, the list with how each one is, adding one by address, and the search.
 * A server's name, models and errors come from another machine, so everything is rendered with `textContent` only. A key is typed
 * here and never read back.
 */
import type { InferenceMessage } from "../../inference/channels";
import type { InferenceUseView, ServerUse } from "../../inference/host";
import type { AgentLinkView } from "../../inference/links";
import type { FoundView } from "../../inference/registry";
import { $, element, ipcMessage } from "./dom";
import { linkChoices, linkLine, loadLine, modelLines, statusLine, useLines } from "./inference-text";

/** How often an open window asks the servers again. Nothing is asked while it is hidden or closed. */
const REFRESH_MS = 30_000;

const panel: { found: FoundView[] | undefined; view?: InferenceUseView } = { found: undefined };

const say = (text: string): void => {
    $("inference-notice").textContent = text;
};

const fail = (error: unknown): void => {
    $("inference-error").textContent = ipcMessage(error);
};

const button = (text: string, onClick: () => Promise<unknown>): HTMLButtonElement => {
    const created = element("button", text);

    created.type = "button";
    created.addEventListener("click", onClick);

    return created;
};

/** Sends one change; the answer is the new view. A failure is shown and leaves the list as it is. */
const request = async (message: InferenceMessage): Promise<boolean> => {
    $("inference-error").textContent = "";

    try {
        render(await globalThis.neoreDevice.inferenceRequest(message));

        return true;
    } catch (error) {
        fail(error);

        return false;
    }
};

const search = async (server?: ServerUse): Promise<void> => {
    const start = $<HTMLButtonElement>("inference-find");

    $("inference-error").textContent = "";
    start.disabled = true;
    say("Searching…");

    try {
        const found = await globalThis.neoreDevice.inferenceFind(server?.id);

        panel.found = found ?? undefined;

        if (found === null) {
            say("");
        } else {
            say(found.length === 0 ? "No model server answered." : `${String(found.length)} found.`);
        }
    } catch (error) {
        say("");
        fail(error);
    } finally {
        start.disabled = false;
    }

    renderFound();
};

const keyForm = (server: ServerUse): HTMLFormElement => {
    const form = element("form");
    const input = element("input");
    const label = element("label", `Key for ${server.name}`);
    const save = element("button", server.hasKey ? "Replace key" : "Save key");

    input.id = `inference-key-${server.id}`;
    input.type = "password";
    input.autocomplete = "off";
    input.maxLength = 4096;
    label.htmlFor = input.id;
    save.type = "submit";
    form.append(label, input, save);
    form.addEventListener("submit", async (event) => {
        event.preventDefault();

        if (input.value.trim() !== "") {
            // Out of the field, so the list is drawn again with what the server says to the new key.
            input.blur();
            await request({ action: "update", id: server.id, key: input.value });
        }
    });

    return form;
};

/** How many requests the server gets at once: empty follows what it reports. */
const limitField = (server: ServerUse): HTMLElement => {
    const row = element("div", undefined, "row");
    const label = element("label", "Requests at once");
    const input = element("input");

    input.id = `inference-limit-${server.id}`;
    input.type = "number";
    input.min = "1";
    input.max = "64";
    input.placeholder = String(server.limit);
    input.value = server.limitIsSet ? String(server.limit) : "";
    label.htmlFor = input.id;
    input.addEventListener("change", async () => {
        const limit = input.value === "" ? null : Number(input.value);

        input.blur();
        await request({ action: "update", id: server.id, limit });
    });
    row.append(label, input);

    return row;
};

const nameField = (server: ServerUse): HTMLElement => {
    const row = element("div", undefined, "row");
    const label = element("label", "Name");
    const input = element("input");

    input.id = `inference-name-${server.id}`;
    input.type = "text";
    input.maxLength = 60;
    input.value = server.name;
    label.htmlFor = input.id;
    input.addEventListener("change", async () => {
        const { value: name } = input;

        input.blur();
        await request({ action: "update", id: server.id, name });
    });
    row.append(label, input);

    return row;
};

const fallbackField = (server: ServerUse, others: ReadonlyArray<ServerUse>): HTMLElement => {
    const row = element("div", undefined, "row");
    const label = element("label", "While it is down, use");
    const select = element("select");

    select.id = `inference-fallback-${server.id}`;
    label.htmlFor = select.id;

    for (const { id, name } of [{ id: "", name: "nothing, wait for it" }, ...others]) {
        const option = element("option", name);

        option.value = id;
        option.selected = id === (server.fallbackId ?? "");
        select.append(option);
    }

    select.addEventListener("change", async () => {
        select.blur();
        await request({ action: "update", fallbackId: select.value === "" ? null : select.value, id: server.id });
    });
    row.append(label, select);

    return row;
};

const serverItem = (server: ServerUse, others: ReadonlyArray<ServerUse>): HTMLLIElement => {
    const item = element("li");
    const { probe } = server;
    const actions = element("div", undefined, "row");

    item.append(element("strong", server.name), element("code", server.baseUrl), element("span", statusLine(server), "muted"));

    if (probe) {
        const load = loadLine(probe);

        if (load !== undefined) {
            item.append(element("span", load, "muted"));
        }

        for (const line of useLines(server, Date.now())) {
            item.append(element("span", line, "muted"));
        }

        for (const line of modelLines(probe.models)) {
            item.append(element("span", line, "muted"));
        }

        if (probe.state === "refused") {
            item.append(keyForm(server));
        }
    }

    item.append(nameField(server), limitField(server));

    if (others.length > 0) {
        item.append(fallbackField(server, others));
    }

    actions.append(button("Check now", async () => await request({ action: "refresh", id: server.id })));

    if (probe?.state === "down") {
        actions.append(button("Find server", async () => await search(server)));
    }

    if (server.hasKey) {
        actions.append(button("Forget key", async () => await request({ action: "update", id: server.id, key: "" })));
    }

    actions.append(button("Remove", async () => await request({ action: "remove", id: server.id })));

    for (const control of actions.children) {
        control.setAttribute("aria-label", `${control.textContent}: ${server.name}`);
    }

    item.append(actions);

    return item;
};

const foundItem = (found: FoundView): HTMLLIElement => {
    const item = element("li");
    const { baseUrl, known, models, needsKey } = found;
    const isListed = panel.view?.servers.some((server) => server.baseUrl === baseUrl) === true;

    const listed = models.map((id) => {
        return { id };
    });
    const serves = modelLines(listed).join(", ");

    item.append(element("code", baseUrl), element("span", needsKey ? "It wants a key." : serves, "muted"));

    if (isListed) {
        item.append(element("span", "In your list.", "muted"));
    } else if (known) {
        item.append(
            element("span", `Looks like ${known.name}: it serves the same model.`),
            button(`Use this address for ${known.name}`, async () => await request({ action: "update", address: baseUrl, id: known.id })),
        );
    } else {
        item.append(button(`Add ${baseUrl}`, async () => await request({ action: "add", address: baseUrl, name: "" })));
    }

    return item;
};

/** One agent: what it is linked to, and a choice of every ready server's models. Choosing one links it. */
const agentItem = (agent: AgentLinkView, view: InferenceUseView): HTMLLIElement => {
    const item = element("li");
    const row = element("div", undefined, "row");
    const label = element("label", "Use server");
    const select = element("select");
    const choices = linkChoices(view.servers, agent.link);
    const chosen = agent.link && choices.findIndex(({ link }) => link.serverId === agent.link?.serverId && link.model === agent.link.model);

    select.id = `inference-agent-${agent.key}`;
    select.disabled = !view.agentLinks.enabled || (agent.taken !== undefined && agent.link === undefined);
    label.htmlFor = select.id;

    for (const [index, name] of [["", "none, its own settings"], ...choices.map(({ name: text }, at) => [String(at), text])] as [string, string][]) {
        const option = element("option", name);

        option.value = index;
        option.selected = index === (chosen === undefined ? "" : String(chosen));
        select.append(option);
    }

    select.addEventListener("change", async () => {
        const choice = choices[Number(select.value)];
        const isUnlink = select.value === "" || choice === undefined;

        select.blur();

        if (!(await request(isUnlink ? { action: "unlink", agentKey: agent.key } : { action: "link", agentKey: agent.key, id: choice.link.serverId, model: choice.link.model }))) {
            // Refused: the list is drawn again as it still is.
            render(view);
        }
    });
    row.append(label, select);
    item.append(element("strong", agent.label), element("span", linkLine(agent, view), "muted"), row);

    return item;
};

const renderFound = (): void => {
    $("inference-found").replaceChildren(...(panel.found ?? []).map((found) => foundItem(found)));
};

const render = (view: InferenceUseView): void => {
    panel.view = view;
    $<HTMLInputElement>("inference-enabled").checked = view.enabled;
    $<HTMLInputElement>("inference-enabled").disabled = false;
    $<HTMLInputElement>("inference-chats").checked = view.chats;
    $<HTMLInputElement>("inference-agents").checked = view.agentLinks.enabled;
    $("inference-agents-none").hidden = view.agentLinks.agents.length > 0;
    $("inference-body").hidden = !view.enabled;
    $("inference-no-keys").hidden = view.keysAvailable;
    $<HTMLInputElement>("inference-key").disabled = !view.keysAvailable;

    if (!view.enabled) {
        panel.found = undefined;
    }

    // What is being typed or chosen would be lost to a redraw; the next change draws the list.
    const { activeElement } = document;
    const isInUse = activeElement instanceof HTMLInputElement || activeElement instanceof HTMLSelectElement;

    if (!isInUse || !$("inference-servers").contains(activeElement)) {
        $("inference-servers").replaceChildren(
            ...view.servers.map((server) =>
                serverItem(
                    server,
                    view.servers.filter((other) => other.id !== server.id),
                ),
            ),
        );
    }

    if (!isInUse || !$("inference-agent-links").contains(activeElement)) {
        $("inference-agent-links").replaceChildren(...view.agentLinks.agents.map((agent) => agentItem(agent, view)));
    }

    renderFound();
};

const refresh = async (): Promise<void> => {
    if (panel.view?.enabled && panel.view.servers.length > 0 && document.visibilityState === "visible") {
        await request({ action: "refresh" });
    }
};

export const initInference = async (): Promise<void> => {
    $("inference-enabled").addEventListener("change", async (event) => {
        await request({ action: "enable", enabled: (event.target as HTMLInputElement).checked });
    });
    $("inference-chats").addEventListener("change", async (event) => {
        await request({ action: "chats", enabled: (event.target as HTMLInputElement).checked });
    });
    $("inference-agents").addEventListener("change", async (event) => {
        await request({ action: "agents", enabled: (event.target as HTMLInputElement).checked });
    });
    $("inference-find").addEventListener("click", async () => await search());
    $("inference-add").addEventListener("submit", async (event) => {
        event.preventDefault();

        const address = $<HTMLInputElement>("inference-address");
        const key = $<HTMLInputElement>("inference-key");
        const name = $<HTMLInputElement>("inference-name");
        const isAdded = await request({ action: "add", address: address.value, name: name.value, ...(key.value !== "" && { key: key.value }) });

        // Kept on a refusal, to correct it; the key is typed again either way.
        key.value = "";

        if (isAdded) {
            address.value = "";
            name.value = "";
        }
    });
    globalThis.neoreDevice.onInferenceChanged(async () => {
        render(await globalThis.neoreDevice.inferenceView());
    });
    render(await globalThis.neoreDevice.inferenceView());
    await refresh();
    setInterval(refresh, REFRESH_MS);
};
