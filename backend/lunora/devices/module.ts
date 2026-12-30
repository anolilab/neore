import { defineModule } from "lunorash/server";

export default defineModule({
    description: "Paired desktop devices and the signed tool calls the backend relays to them.",
    tables: ["agentSignIns", "deviceCalls", "devicePairingRevocations", "devices", "deviceUsageAnswers"],
});
