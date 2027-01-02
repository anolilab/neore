import { castToId, endlessMutationLoop, isBackend, missingRateLimitTier, nestedRun, unlistedClaimScope, unmaskedToken } from "./backend-rules.mjs";
import { desktopFetchRedirect, fireEventForInput, hostMatchedAsText, rustWaitWithoutDeadline, unserializedSettingsSwitch } from "./client-rules.mjs";
import { dateNowInTransaction, looseTimestampBound } from "./clock-rules.mjs";
import { errorWithoutStatus } from "./error-rules.mjs";
import {
    agentsWithoutClaudeLink,
    anyRejection,
    cachedRejection,
    detachedJsdoc,
    disableWithoutReason,
    fetchWithoutDeadline,
    isSource,
    longAgentsItem,
    pipeToQuietGrep,
    privatePlanPath,
    rawControlCharacter,
    realDelayInTest,
} from "./general-rules.mjs";
import { unpinnedBaseImage, unpinnedPipInstall } from "./image-rules.mjs";
import { globalLinguiInstance } from "./lingui-rules.mjs";
import { privateValueInMarkup } from "./private-rules.mjs";
import { testTimeoutOverride, unrestoredStub } from "./test-rules.mjs";
import { sliceSplitsPair } from "./text-rules.mjs";
import {
    enterWithoutCompositionCheck,
    formValidatorReturnsResult,
    leadingImportantModifier,
    liveRegionMountedWithItsMessage,
    numberShownWithToFixed,
    pixelTextSize,
    rawPaletteClass,
    siblingsShareKey,
    smallIconButtonWithoutCoarseArea,
    translateTemplateFromArgument,
} from "./web-rules.mjs";

/** Every rule of this repository. A new one needs a case in `rules.test.mjs`; `check.mjs --update` records what it finds today. */
export default [
    agentsWithoutClaudeLink,
    anyRejection,
    cachedRejection,
    castToId,
    dateNowInTransaction,
    desktopFetchRedirect,
    detachedJsdoc,
    disableWithoutReason,
    endlessMutationLoop,
    enterWithoutCompositionCheck,
    errorWithoutStatus(isBackend),
    // Components and routes load through the query client, which has its own retries and limits.
    fetchWithoutDeadline((path) => isSource(path) && !/\.tsx$|(?:^|\/)(?:client|components|e2e|features|pages|routes|scripts|tools)\//u.test(path)),
    fireEventForInput,
    formValidatorReturnsResult,
    globalLinguiInstance,
    hostMatchedAsText,
    leadingImportantModifier,
    liveRegionMountedWithItsMessage,
    longAgentsItem,
    looseTimestampBound,
    missingRateLimitTier,
    nestedRun,
    numberShownWithToFixed,
    pipeToQuietGrep,
    pixelTextSize,
    privatePlanPath("neore"),
    privateValueInMarkup,
    rawControlCharacter,
    rawPaletteClass,
    realDelayInTest,
    rustWaitWithoutDeadline,
    siblingsShareKey,
    sliceSplitsPair,
    smallIconButtonWithoutCoarseArea,
    testTimeoutOverride,
    translateTemplateFromArgument,
    unlistedClaimScope,
    unmaskedToken,
    unpinnedBaseImage,
    unpinnedPipInstall,
    unrestoredStub,
    unserializedSettingsSwitch,
];
