/**
 * What "Continue" sends to a coding agent whose last turn stopped early, in every language the web (`host-composer.tsx`) and the phone (`host-run/text.ts`) say it in. The
 * words are the app's and name nothing, so the computer need not start the agent again for them (`keepStanding`, `docs/agents/acp-key-chats.md`). A client whose words are
 * not here, an older one for example, is treated like one that sends any other prompt.
 */
const CONTINUE_PROMPTS = new Set([
    "Continua da dove ti eri fermato.",
    "Continúa donde lo dejaste.",
    "Continue de onde parou.",
    "Continue where you left off.",
    "Kontynuuj od miejsca, w którym przerwano.",
    "Kontynuuj od miejsca, w którym skończyłeś.",
    "Mach dort weiter, wo du aufgehört hast.",
    "Reprends là où tu t’es arrêté.",
    "Reprenez là où vous vous étiez arrêté.",
    "Riprendi da dove avevi lasciato.",
    "中断したところから続けてください。",
    "从上次中断的地方继续。",
    "从中断的地方继续。",
    "前回の続きから再開します。",
]);

/** Whether `text` is that sentence and nothing else. */
export const isContinuePrompt = (text: string): boolean => CONTINUE_PROMPTS.has(text);
