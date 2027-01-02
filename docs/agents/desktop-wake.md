# The computer wakes

The reasoning behind the rule in `apps/desktop/AGENTS.md` ("Wake", `main.ts#broadcastWake`, `preload.ts#onWake`,
`apps/web/src/lib/native/wake-check.tsx`, `packages/client-runtime/src/wake-check.ts`).

**Why the page needs telling.** The live client reopens a socket that waits for its next attempt on the browser's `online` and
`visibilitychange`. A laptop that wakes in a window that never hid, on a network that never dropped, fires neither, so a socket
in a grown reconnect delay (up to 30 s) keeps waiting, and every open screen is as old as the sleep.

**The event.** Main listens to `powerMonitor` `resume` and sends `CHANNEL.wake`, with no payload, to every window that shows
the site, hidden or minimised ones too (their page has no other way to learn it). A window on the recovery page, and the
terminal, device, dictation and quick-composer windows, get nothing: they are not in `siteWindows`. The preload exposes `onWake`
only with the `wake` capability, so an older page never sees it, and the page calls `onNativeWake`, which is a no-op for a
desktop without the capability: an older desktop with a newer page changes nothing, and a newer desktop with an older page
sends an event nobody listens to.

**What the page does**, once per wake (a second one within `MIN_WAKE_GAP_MS`, the quick sleep and wake, is the same wake):

- `client.wake()`: a socket waiting out a reconnect delay opens at once and the delay is reset. With no network yet the attempt
  fails and the next wait starts from the first delay, not the grown one; the browser's `online` event does the same again when
  the network returns. A socket that looks open is sent a ping; when no frame at all comes back within `wakeProbeTimeoutMs`
  (5 s) it is replaced and resumes each subscription from its last cursor; one that answers is kept as it is. Chat replies
  and host turns are HTTP streams, not frames on this socket, so a replaced socket ends none of them; only a stream opened through the
  client's own socket (which is not durable) would end, and none of our apps opens one. With no
  network the replacement fails and the normal backoff starts from the first delay.
- Reads the open screens' queries that are past their stale time and hold no subscription (`LiveQueryManager.isSubscribed`),
  only while `navigator.onLine` (offline, the reconnect's own read is the one that runs), and without cutting a read already
  running (`cancelRefetch: false`). A subscribed query is left out: its read answers from the last push, which would bring
  nothing current and would undo an optimistic `setQueryData`; the reseed after a reconnect makes it current.

It is mounted while someone is signed in (`NativeBridge`), so sign-out removes the listener.

**Order.** The client is woken first, then the reads start. They are HTTP calls (`client.query`), not frames on the socket, so
they neither wait for the probe nor fail because of it. A subscribed query is made current by the reseed of the replaced socket.

**Measured (simulated: the real client, a fake socket and fake timers; a sleep is a jump of the clock with no timer run).**
Before `wake()` probed: a dead socket that looks open was replaced 60.25 s after the wake for a 20 s sleep and 30.25 s for a
60 s or 300 s sleep (the heartbeat). Now an open socket that stays silent is replaced 5 s after the wake, and one that answers
is kept (`wake-check.test.ts`). A socket waiting out a 16 s reconnect delay: 16 s without the check, 0 ms with it. Not timed
on a real computer.

**A plain browser tab** has no such event. A timer that notices a large jump of the wall clock (a gap far over its own
period) would give the same signal for it with the same `createWakeCheck`; it is not added.

**To time it by hand:** start a chat reply or open the chat list, close the lid for 2 minutes, open it, and watch the network panel
of the window (`View > Toggle Developer Tools` in a dev build) for the WebSocket: note the seconds until a new `connect` request
and until a change made on another device shows.
