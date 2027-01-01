# USAGE — REFERENCE

Reasons, history and detail of the rules in the `AGENTS.md` of the folder, moved out of it word for word. The rules stay in that file.
## Organization view

From `backend/lunora/usage/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- A sealed cohort (`sealedCohortsOf`) that lost a member shows with the members it has (owner's decision, 2026-11-23), never with fewer than three (`MIN_MEMBERS_SHORT_COHORT`: a member reading two would subtract their own spend); one with a member being erased is withheld.

- Every guest row still moves: an older one that cannot join the guest's cohort is held (`heldFrom`), kept for export and erasure until retention prunes it, and never read by the view or the reconcile; the hold is decided at a row's first import, and the clear's re-import keeps it.
