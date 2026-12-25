/**
 * The other addresses of a server: the same machine on another network, tried before the address it was paired at. The core
 * checks each one, and a connection to it has to present the server's pinned key.
 */
import type { OverlayPeer } from "../overlay-peers";
import type { HostView } from "../types";
import { element, ipcMessage } from "./dom";

interface RouteTools {
    button: (text: string, run: () => Promise<void> | void, about?: string) => HTMLButtonElement;
    listItem: (text: string, action?: string, run?: () => Promise<void> | void) => HTMLLIElement;
    save: (alternates: string[]) => Promise<void>;
}

/** What to say when the open connection does not use the address the server is known by. */
export const routeText = (host: Pick<HostView, "address" | "route">): string | null =>
    (host.route === null || host.route === host.address ? null : `Connected directly at ${host.route}.`);

const peerItem = (peer: OverlayPeer, host: HostView, { button, save }: RouteTools): HTMLLIElement => {
    const item = element("li");

    item.append(element("span", `${peer.name} — ${peer.network}, ${peer.online ? "online" : "offline"}`, "muted"));

    for (const address of peer.addresses) {
        if (address !== host.address && !host.alternates.includes(address)) {
            item.append(button(`Add ${address}`, () => save([...host.alternates, address]), host.name));
        }
    }

    return item;
};

export const serverRoutes = (host: HostView, tools: RouteTools): HTMLElement => {
    const { button, listItem, save } = tools;
    const section = element("section");
    const heading = element("h4", "Other addresses");
    const list = element("ul");
    const row = element("div", undefined, "row");
    const label = element("label", `Another address of ${host.name}`, "sr-only");
    const typed = element("input");
    const peers = element("ul");
    const note = element("p", undefined, "muted");

    heading.id = `host-routes-${host.deviceId}`;
    section.setAttribute("aria-labelledby", heading.id);
    list.append(
        ...(host.alternates.length === 0
            ? [listItem("None. Add this server's address on your office network, Tailscale or NetBird to reach it directly when you are there.")]
            : host.alternates.map((address) => listItem(address, "Remove", () => save(host.alternates.filter((other) => other !== address))))),
    );
    typed.type = "text";
    typed.id = `host-route-${host.deviceId}`;
    typed.placeholder = "office.example.com";
    typed.autocomplete = "off";
    typed.spellcheck = false;
    label.htmlFor = typed.id;
    note.setAttribute("role", "status");
    peers.hidden = true;
    peers.setAttribute("aria-label", "Computers on your Tailscale and NetBird networks");

    const add = button("Add address", async () => {
        const address = typed.value.trim();

        if (address !== "") {
            await save([...host.alternates, address]);
        }
    });
    const find = button(
        "Find on Tailscale or NetBird",
        async () => {
            note.textContent = "Looking…";

            try {
                const result = await globalThis.neoreDevice.overlayPeers();

                peers.replaceChildren(...result.peers.map((peer) => peerItem(peer, host, tools)));
                peers.hidden = result.peers.length === 0;

                if (result.found.length === 0) {
                    note.textContent = "Neither Tailscale nor NetBird is installed on this computer.";
                } else {
                    note.textContent = result.peers.length === 0 ? `${result.found.join(" and ")} lists no other computer. Is it signed in and running?` : "";
                }
            } catch (error) {
                note.textContent = ipcMessage(error);
            }
        },
        host.name,
    );

    row.append(label, typed, add, find);
    section.append(
        heading,
        element("p", "Tried in this order before the address above, which stays the fallback. One is used only if it presents this server's pinned key.", "muted"),
        list,
        row,
        note,
        peers,
    );

    return section;
};
