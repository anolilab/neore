import { createAudioPlayer, setAudioModeAsync } from "expo-audio";
import { AppState } from "react-native";

import { createVoicePlayer } from "./voice-player";

export const voicePlayer = createVoicePlayer({
    create: (uri, onStatus) => {
        const player = createAudioPlayer(uri);
        const background = AppState.addEventListener("change", (state) => {
            if (state === "background") {
                voicePlayer.toBackground();
            }
        });

        player.addListener("playbackStatusUpdate", onStatus);

        return {
            pause: () => player.pause(),
            play: () => player.play(),
            remove: () => {
                background.remove();
                // Not `remove()`: on iOS that only takes the player off the module's list, and it plays on.
                player.release();
            },
            seekTo: async (seconds) => await player.seekTo(seconds),
        };
    },
    // Said each time: iOS keeps a player silent with the ringer off unless told otherwise, and a dictation changes the mode.
    prepare: async () => await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }),
    wait: async (ms) =>
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        }),
});
