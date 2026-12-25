import { rustCheck } from "../../rust.mjs";

// The slow suite runs on the agent's tree, so a marker file proves nothing and none is asked for.
rustCheck(import.meta.url, ["slow"]);
