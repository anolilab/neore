import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";
import type { Live } from "@/projects/live-follow";

import type { SkillRow } from "./skills-api";
import { watchEnabledSkills } from "./skills-api";

/** The skills switched on for this account, live. `rows` is `undefined` until the first answer. */
export const useEnabledSkills = (): Live<SkillRow> => useLive((onRows, onError) => watchEnabledSkills(getClient(), onRows, onError), "skills:enabled");
