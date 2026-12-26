import { createAudioPlayer, setAudioModeAsync } from "expo-audio";
import { AppState } from "react-native";

import { RECORDS_ON } from "../../voice/audio-session";
import { createVoicePlayer } from "./voice-player";

export const voicePlayer = createVoicePlayer({
    create: (uri, onStatus) => {
        const player = createAudioPlayer(uri);

        player.addListener("playbackStatusUpdate", onStatus);

        return {
            pause: () => player.pause(),
            play: () => player.play(),
            // Not `remove()`: on iOS that only takes the player off the module's list, and it plays on.
            remove: () => player.release(),
            seekTo: async (seconds) => await player.seekTo(seconds),
        };
    },
    onBackground: (listener) => {
        AppState.addEventListener("change", (state) => {
            if (state === "background") {
                listener();
            }
        });
    },
    // Said each time: iOS keeps a player silent with the ringer off unless told otherwise, and a dictation changes the mode.
    prepare: async () => await setAudioModeAsync({ ...RECORDS_ON, allowsRecording: false, playsInSilentMode: true }),
    wait: async (ms) =>
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        }),
});
