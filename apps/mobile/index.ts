// First: what the first screen waits on starts while the rest of the bundle is still loading.
import "./src/launch/start-launch-reads";
// The phone-push background task must exist before the app starts: a push can launch the app headless (Android).
import "./src/notifications/background-task";
import "expo-router/entry";
