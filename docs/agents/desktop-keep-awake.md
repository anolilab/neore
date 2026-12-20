# Keep-awake during host turns

The reasoning behind the rule in `apps/desktop/AGENTS.md` ("Keep-awake during host turns", `acp/keep-awake.ts`).

One `powerSaveBlocker` of the kind `prevent-app-suspension` is held while any host session of this app is `busy`, on this computer
and on every SSH server. The system stays awake and the display may sleep, so a long agent turn is not cut off by the computer
suspending.

Each `AcpManager` reports through the one `SleepLock`, from its session change callback (not the debounced timer) and in `killAll`,
so a turn that ends between two timer ticks still releases the lock. A blocker that throws is logged and never fails a turn: staying
awake is a convenience, not a condition of the work.
