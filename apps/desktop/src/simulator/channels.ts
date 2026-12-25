/** Channels of the simulator window's own page. The site's preload has none of them. */
export const SIMULATOR_CHANNEL = {
    act: "neore:simulator:act",
    frame: "neore:simulator:frame",
    hold: "neore:simulator:hold",
    list: "neore:simulator:list",
    start: "neore:simulator:start",
    stop: "neore:simulator:stop",
} as const;

export const SIMULATOR_EVENT = { changed: "neore:simulator:changed" } as const;
