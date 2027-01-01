import { createWakeCheck } from "@neore/client-runtime";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { useLunora } from "@/lib/lunora/crpc";

import { onNativeWake } from "./shell-inbox";

/**
 * Mounted while someone is signed in, inside the shell: when the computer wakes, the page checks its live connection and
 * reads what the open screens hold past its stale time (`createWakeCheck`). Gone with the sign-in, it listens no longer.
 */
const WakeCheck = (): null => {
    const client = useLunora();
    const queryClient = useQueryClient();

    useEffect(() => onNativeWake(createWakeCheck({ client, queryClient })), [client, queryClient]);

    return null;
};

export default WakeCheck;
