/**
 * Android's data-only phone push. The message carries only ids, so expo-notifications runs this task (foreground,
 * background or terminated) instead of showing anything; the task fetches the text and shows the notification itself
 * (`showDataOnlyPush`).
 *
 * Loaded first, from the app entry (`index.ts`): a background task must be defined at module scope before the app
 * starts, or a push that launches the app finds no task.
 */
import {
    AndroidImportance,
    cancelScheduledNotificationAsync,
    dismissNotificationAsync,
    registerTaskAsync,
    scheduleNotificationAsync,
    setNotificationChannelAsync,
} from "expo-notifications";
import { defineTask } from "expo-task-manager";
import { Platform } from "react-native";

import { readSignedInGrant } from "../auth/signed-out-grant";
import { loadConfig } from "../lib/config";
import { isChatOnScreen } from "./chat-on-screen";
import { ANDROID_CHANNEL_ID, channelName, deviceLocale } from "./push-channel";
import type { PushText } from "./push-content";
import { dataOnlyPushIds, fetchPushContent, PHONE_PUSH_TASK, pushPlaceholder, showDataOnlyPush } from "./push-content";
import type { PushIds } from "./push-registration";

const registerPushTask = async (): Promise<void> => {
    try {
        await registerTaskAsync(PHONE_PUSH_TASK);
    } catch (registerError) {
        // eslint-disable-next-line no-console -- no logger this early; a push task that never runs must not be silent
        console.warn("Could not register the push notification task.", registerError);
    }
};

/** The attempt to register the task. The first device registration waits for it, so it never reads the task as missing. */
let taskRegistration: Promise<void> = Promise.resolve();

export const pushTaskRegistration = async (): Promise<void> => await taskRegistration;

if (Platform.OS === "android") {
    defineTask(PHONE_PUSH_TASK, async ({ data, error }) => {
        if (error) {
            // eslint-disable-next-line no-console -- no logger in a background task; a lost push must not be silent
            console.warn("The push notification task could not run.", error);

            return;
        }

        const locale = deviceLocale();

        let isPosted = false;

        // Keyed by the notification: a send that runs twice replaces the first alert instead of adding a second.
        const post = async (text: PushText, ids: PushIds) => {
            await scheduleNotificationAsync({
                content: { ...text, data: { ...ids } },
                identifier: ids.notificationId,
                trigger: { channelId: ANDROID_CHANNEL_ID },
            });
            isPosted = true;
        };

        try {
            const { lunoraUrl } = loadConfig();

            await showDataOnlyPush(data, {
                fetchContent: async (grant, notificationId) => await fetchPushContent({ fetch, grant, lunoraUrl, notificationId }),
                isOnScreen: isChatOnScreen,
                locale,
                // The task can run with no screen up: the channel may not exist yet in this process.
                prepare: async () => {
                    await setNotificationChannelAsync(ANDROID_CHANNEL_ID, { importance: AndroidImportance.HIGH, name: channelName(locale) });
                },
                retract: async (ids) => {
                    // Queued but not yet shown is still a live alert: cancel it as well as dismissing it. A failed cancel must
                    // not leave the shown alert up, so the dismiss runs either way.
                    try {
                        await cancelScheduledNotificationAsync(ids.notificationId);
                    } finally {
                        await dismissNotificationAsync(ids.notificationId);
                    }
                },
                session: readSignedInGrant,
                show: post,
            });
        } catch (taskError) {
            // eslint-disable-next-line no-console -- no logger in a background task; a lost push must not be silent
            console.warn("Could not show a push notification.", taskError);

            // Nothing posted yet: post the placeholder without its chat, keyed like the real alert, so the notification is not
            // lost. It carries no text and no chat, so it is safe whoever is signed in. Once an alert is up, showDataOnlyPush
            // owns taking it back, so a failure after that must not put a placeholder back.
            const ids = dataOnlyPushIds(data);

            if (ids && !isPosted) {
                try {
                    await post(pushPlaceholder(locale), { notificationId: ids.notificationId });
                } catch (fallbackError) {
                    // eslint-disable-next-line no-console -- no logger in a background task; a lost push must not be silent
                    console.warn("Could not show the placeholder for a push notification.", fallbackError);
                }
            }
        }
    });

    // eslint-disable-next-line unicorn/prefer-top-level-await -- Hermes has no top-level await; the app must not wait on this
    taskRegistration = registerPushTask();
}
