import { isValidShortcut } from "@neore/backend/auth/shortcut";
import { describe, expect, it } from "vitest";

import type { DesktopPlatform } from "@/features/download/lib/detect-platform";

import type { ReservedChordEnvironment } from "./reserved-chords";
import { reservedChordReason } from "./reserved-chords";

const browserTab = (platform: DesktopPlatform): ReservedChordEnvironment => {
    return { inDesktopShell: false, platform };
};
const shell = (platform: DesktopPlatform): ReservedChordEnvironment => {
    return { inDesktopShell: true, platform };
};

const WINDOWS_LINUX_BROWSER_CHORDS = [
    "ctrl+w",
    "ctrl+f4",
    "ctrl+shift+w",
    "ctrl+t",
    "ctrl+shift+t",
    "ctrl+n",
    "ctrl+shift+n",
    "ctrl+tab",
    "ctrl+shift+tab",
    "ctrl+pagedown",
    "ctrl+pageup",
];
const MAC_BROWSER_CHORDS = ["ctrl+w", "ctrl+shift+w", "ctrl+t", "ctrl+shift+t", "ctrl+n", "ctrl+shift+n", "ctrl+alt+arrowright", "ctrl+alt+arrowleft"];
const MAC_SYSTEM_CHORDS = ["ctrl+q", "ctrl+tab", "ctrl+space", "ctrl+alt+escape"];
// A Mac chord both the browser and the system could name stays with the system, so the shell (no browser chords) reports it.
const MAC_BROWSER_ONLY_CHORDS = MAC_BROWSER_CHORDS.filter((browserChord) => !MAC_SYSTEM_CHORDS.includes(browserChord));
const WINDOWS_SYSTEM_CHORDS = ["alt+f4", "alt+tab", "ctrl+alt+delete", "ctrl+escape"];

describe("reservedChordReason: browsers", () => {
    it.each(WINDOWS_LINUX_BROWSER_CHORDS)("%s is a browser chord on Windows and on Linux", (chord) => {
        expect(reservedChordReason(chord, browserTab("windows"))).toBe("browser");
        expect(reservedChordReason(chord, browserTab("linux"))).toBe("browser");
    });

    it.each(MAC_BROWSER_CHORDS)("%s is a browser chord on a Mac, where Command is written ctrl", (chord) => {
        expect(reservedChordReason(chord, browserTab("macos"))).toBe("browser");
    });

    it("lists a chord only where a source says it is taken", () => {
        // The Mac's next tab is Command+Option+Right; Ctrl+PageDown and Ctrl+F4 are not browser chords there.
        expect(reservedChordReason("ctrl+pagedown", browserTab("macos"))).toBeUndefined();
        expect(reservedChordReason("ctrl+f4", browserTab("macos"))).toBeUndefined();
        // Windows and Linux have no Option+Right tab switch.
        expect(reservedChordReason("ctrl+alt+arrowright", browserTab("windows"))).toBeUndefined();
    });
});

describe("reservedChordReason: the system", () => {
    it.each(MAC_SYSTEM_CHORDS)("%s is a system chord on a Mac", (chord) => {
        expect(reservedChordReason(chord, browserTab("macos"))).toBe("system");
    });

    it.each(WINDOWS_SYSTEM_CHORDS)("%s is a system chord on Windows", (chord) => {
        expect(reservedChordReason(chord, browserTab("windows"))).toBe("system");
    });

    it("names the system, not the browser, where both take a chord", () => {
        // Alt+F4 closes a Chromium window too, and Command+Q quits it.
        expect(reservedChordReason("alt+f4", browserTab("windows"))).toBe("system");
        expect(reservedChordReason("ctrl+q", browserTab("macos"))).toBe("system");
    });

    it("lists no system chord for Linux, whose desktops differ", () => {
        for (const chord of [...WINDOWS_SYSTEM_CHORDS, ...MAC_SYSTEM_CHORDS]) {
            expect(reservedChordReason(chord, browserTab("linux"))).not.toBe("system");
        }

        expect(reservedChordReason("alt+f4", browserTab("linux"))).toBeUndefined();
        expect(reservedChordReason("alt+tab", browserTab("linux"))).toBeUndefined();
    });

    it("does not carry one platform's system chords to another", () => {
        expect(reservedChordReason("alt+f4", browserTab("macos"))).toBeUndefined();
        expect(reservedChordReason("ctrl+q", browserTab("windows"))).toBeUndefined();
        expect(reservedChordReason("ctrl+space", browserTab("windows"))).toBeUndefined();
    });
});

describe("reservedChordReason: the desktop shell", () => {
    it("leaves the browser's tab chords free, because the shell has its own menu", () => {
        for (const chord of WINDOWS_LINUX_BROWSER_CHORDS) {
            expect(reservedChordReason(chord, shell("windows"))).toBeUndefined();
            expect(reservedChordReason(chord, shell("linux"))).toBeUndefined();
        }

        for (const chord of MAC_BROWSER_ONLY_CHORDS) {
            expect(reservedChordReason(chord, shell("macos"))).toBeUndefined();
        }
    });

    it("still reports what the system takes", () => {
        expect(reservedChordReason("ctrl+q", shell("macos"))).toBe("system");
        expect(reservedChordReason("ctrl+tab", shell("macos"))).toBe("system");
        expect(reservedChordReason("alt+f4", shell("windows"))).toBe("system");
        expect(reservedChordReason("alt+tab", shell("windows"))).toBe("system");
    });

    it("does not report New Chat's accelerator, which the shell's menu only displays", () => {
        expect(reservedChordReason("ctrl+n", shell("windows"))).toBeUndefined();
        expect(reservedChordReason("ctrl+n", shell("macos"))).toBeUndefined();
        expect(reservedChordReason("ctrl+n", shell("linux"))).toBeUndefined();
    });
});

describe("reservedChordReason: other chords and platforms", () => {
    it.each(["ctrl+k", "ctrl+shift+m", "ctrl+b", "alt+arrowup", "ctrl+shift+backspace", "escape", "f", "ctrl+/"])("%s is not reserved anywhere", (chord) => {
        for (const platform of ["macos", "windows", "linux", "other"] as const) {
            expect(reservedChordReason(chord, browserTab(platform))).toBeUndefined();
            expect(reservedChordReason(chord, shell(platform))).toBeUndefined();
        }
    });

    it("lists nothing for a platform it does not know (a phone or tablet)", () => {
        for (const chord of [...WINDOWS_LINUX_BROWSER_CHORDS, ...MAC_SYSTEM_CHORDS, ...WINDOWS_SYSTEM_CHORDS]) {
            expect(reservedChordReason(chord, browserTab("other"))).toBeUndefined();
            expect(reservedChordReason(chord, shell("other"))).toBeUndefined();
        }
    });

    it("an empty binding is not reserved", () => {
        expect(reservedChordReason("", browserTab("windows"))).toBeUndefined();
        expect(reservedChordReason("  ", browserTab("windows"))).toBeUndefined();
    });
});

describe("reservedChordReason: spelling", () => {
    it("ignores case and the order of the modifiers", () => {
        expect(reservedChordReason("CTRL+Shift+N", browserTab("windows"))).toBe("browser");
        expect(reservedChordReason("shift+ctrl+n", browserTab("linux"))).toBe("browser");
        expect(reservedChordReason("Shift+Ctrl+T", browserTab("macos"))).toBe("browser");
        expect(reservedChordReason("Alt+F4", browserTab("windows"))).toBe("system");
    });

    it("reads Control, Command and Meta as one key on a Mac, as the recorder and the editor do", () => {
        expect(reservedChordReason("cmd+w", browserTab("macos"))).toBe("browser");
        expect(reservedChordReason("command+shift+t", browserTab("macos"))).toBe("browser");
        expect(reservedChordReason("meta+q", browserTab("macos"))).toBe("system");
        expect(reservedChordReason("control+w", browserTab("macos"))).toBe("browser");
        expect(reservedChordReason("cmd+option+arrowright", browserTab("macos"))).toBe("browser");
    });

    it("keeps Command apart from Control elsewhere: Meta is the Windows key, not Ctrl+W", () => {
        expect(reservedChordReason("control+w", browserTab("windows"))).toBe("browser");
        expect(reservedChordReason("meta+w", browserTab("windows"))).toBeUndefined();
        expect(reservedChordReason("cmd+t", browserTab("linux"))).toBeUndefined();
    });
});

describe("the chord tables", () => {
    it("holds only chords the shortcut parser accepts", () => {
        for (const chord of [...WINDOWS_LINUX_BROWSER_CHORDS, ...MAC_BROWSER_CHORDS, ...MAC_SYSTEM_CHORDS, ...WINDOWS_SYSTEM_CHORDS]) {
            expect(isValidShortcut(chord)).toBe(true);
        }
    });
});
