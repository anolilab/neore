/**
 * Tools Index
 * Exports all available tools for the AI agent
 */

// Import all tools for local use in helper functions
import academicSearchTool from "./academic-search";
import askUserTool from "./ask-user";
import browserTool from "./browser";
import canvasAITool from "./canvas-ai";
import checkLimitsTool from "./check-limits";
import codeExecutionTool from "./code-execution";
import codeSearchTool from "./code-search";
import companySearchTool from "./company-search";
import { updateProjectTool } from "../../projects/agent-update";
import { createAgentTool } from "../../skills/agent-creation";
import createDesignTool from "./create-design";
import createDocumentTool from "./create-document";
import createPresentationTool from "./create-presentation";
import { coinDataByContractTool, coinDataTool, coinOhlcTool } from "./crypto-tools";
import { currencyConverterTool, listCurrenciesTool } from "./currency-converter";
import datetimeTool from "./datetime";
import deepResearchTool from "./deep-research";
import delegateToCodingAgentTool from "./delegate-to-coding-agent";
import delegateToSubAgentTool from "./delegate-to-sub-agent";
import deepfakeDetectionTool from "./deepfake-detection";
import fileOperationsTool from "./file-operations";
import flightTrackerTool from "./flight-tracker";
import githubSearchTool from "./github-search";
import {
    changeLabelsAndReviewersTool,
    editPullRequestTool,
    mergePullRequestTool,
    readFailingChecksTool,
    readPullRequestTool,
    replyToReviewCommentTool,
    rerunFailedChecksTool,
    resolveReviewThreadTool,
    unwatchPullRequestTool,
    watchPullRequestTool,
} from "./pull-request";
import imageEditingTool from "./image-editing";
import imageGenerationTool from "./image-generation";
import imageSearchTool from "./image-search";
import { keepChatAfterMergeTool } from "./keep-chat-after-merge";
import knowledgeSearchTool from "./knowledge-search";
import { arrangeChatsTool, listChatsTool } from "./arrange-chats";
import { linkIssueTool } from "./link-issue";
import { waitForPersonTool } from "./wait-for-person";
import { findPlaceTool, nearbyPlacesSearchTool } from "./map-tools";
import movieTvSearchTool from "./movie-tv-search";
import messageWorkerTool from "./message-worker";
import musicGenerationTool from "./music-generation";
import peopleSearchTool from "./people-search";
import redditSearchTool from "./reddit-search";
import forgetTool from "./forget";
import renderUITool from "./render-ui";
import scheduleFollowUpTool from "./schedule-follow-up";
import rememberTool from "./remember";
import requestSecretTool from "./request-secret";
import retrieveTool from "./retrieve";
import { saveSecretAsProviderKeyTool, setMcpServerSecretTool } from "./use-secret";
import searchMemoryTool from "./search-memory";
import searchPastChatsTool from "./search-past-chats";
import signInWithSavedLoginTool from "./site-login";
import sendSecretTool from "./send-secret";
import shellExecutionTool from "./shell-execution";
import spotifySearchTool from "./spotify-search";
import stockChartTool from "./stock-chart";
import taskListTool from "./task-list";
import { listLanguagesTool, textTranslateTool } from "./text-translate";
// ─── Tool Availability ─────────────────────────────────────────────────────────
// Import locally for use in helper functions below
import { getMissingEnvVariables, isToolAvailable } from "./tool-env-requirements";
import { trendingMoviesTool, trendingTvTool } from "./trending-media";
import updateDesignTool from "./update-design";
import updateDocumentTool from "./update-document";
import updateSlideTool from "./update-slide";
import videoGenerationTool from "./video-generation";
import videoSearchTool from "./video-search";
import visionAnalysisTool from "./vision-analysis";
import weatherTool from "./weather";
import webSearchTool from "./web-search";
import wolframAlphaTool from "./wolfram-alpha";
import xSearchTool from "./x-search";
import youtubeSearchTool from "./youtube-search";

export { updateProjectTool } from "../../projects/agent-update";
export { createAgentTool } from "../../skills/agent-creation";
export type { AcademicResult } from "./academic-search";
// Re-export all tools
export { default as academicSearchTool } from "./academic-search";
export { arrangeChatsTool, listChatsTool } from "./arrange-chats";
export type { AskUserInput, AskUserOutput } from "./ask-user";
export { default as askUserTool } from "./ask-user";
export type { BrowserResult } from "./browser";
export { default as browserTool } from "./browser";
export { default as canvasAITool } from "./canvas-ai";
export { default as checkLimitsTool } from "./check-limits";
export { default as codeExecutionTool } from "./code-execution";
export type { StackOverflowAnswer, StackOverflowQuestion } from "./code-search";
export { default as codeSearchTool } from "./code-search";
export { default as companySearchTool } from "./company-search";
export { default as createDesignTool } from "./create-design";
export { default as createDocumentTool } from "./create-document";
export { default as createPresentationTool } from "./create-presentation";
export type { CoinData, OHLCData } from "./crypto-tools";
export { coinDataByContractTool, coinDataTool, coinOhlcTool } from "./crypto-tools";
export type { ConversionResult } from "./currency-converter";
export { currencyConverterTool, listCurrenciesTool } from "./currency-converter";
export { default as datetimeTool } from "./datetime";
export { default as deepResearchTool } from "./deep-research";
export { default as deepfakeDetectionTool } from "./deepfake-detection";
export type { DelegateToCodingAgentOutput } from "./delegate-to-coding-agent";
export { default as delegateToCodingAgentTool } from "./delegate-to-coding-agent";
export type { DelegateToSubAgentOutput } from "./delegate-to-sub-agent";
export { default as delegateToSubAgentTool } from "./delegate-to-sub-agent";
export { default as fileOperationsTool } from "./file-operations";
export type { FlightData } from "./flight-tracker";
export { default as flightTrackerTool } from "./flight-tracker";
export { default as forgetTool } from "./forget";
export type { GitHubCodeResult, GitHubIssue, GitHubRepoInfo } from "./github-search";
export { default as githubSearchTool } from "./github-search";
export { default as imageEditingTool } from "./image-editing";
export { default as imageGenerationTool } from "./image-generation";
export { default as imageSearchTool } from "./image-search";
export { keepChatAfterMergeTool } from "./keep-chat-after-merge";
export { default as knowledgeSearchTool } from "./knowledge-search";
export { linkIssueTool } from "./link-issue";
export type { GeocodingResult, NearbyPlace } from "./map-tools";
export { findPlaceTool, nearbyPlacesSearchTool } from "./map-tools";
export type { MessageWorkerOutput } from "./message-worker";
export { default as messageWorkerTool } from "./message-worker";
export type { MediaDetails, MediaResult } from "./movie-tv-search";
export { default as movieTvSearchTool } from "./movie-tv-search";
export { default as musicGenerationTool } from "./music-generation";
export { default as peopleSearchTool } from "./people-search";
export {
    changeLabelsAndReviewersTool,
    editPullRequestTool,
    mergePullRequestTool,
    readFailingChecksTool,
    readPullRequestTool,
    replyToReviewCommentTool,
    rerunFailedChecksTool,
    resolveReviewThreadTool,
    unwatchPullRequestTool,
    watchPullRequestTool,
} from "./pull-request";
export type { RedditPost } from "./reddit-search";
export { default as redditSearchTool } from "./reddit-search";
export { default as rememberTool } from "./remember";
export type { RenderUIOutput } from "./render-ui";
export { default as renderUITool } from "./render-ui";
export type { RequestSecretInput, RequestSecretOutput } from "./request-secret";
export { default as requestSecretTool } from "./request-secret";
export type { RetrievedContent } from "./retrieve";
export { default as retrieveTool } from "./retrieve";
export { default as scheduleFollowUpTool } from "./schedule-follow-up";
export { default as searchMemoryTool } from "./search-memory";
export { default as searchPastChatsTool } from "./search-past-chats";
export { default as sendSecretTool } from "./send-secret";
export { default as shellExecutionTool } from "./shell-execution";
export { default as signInWithSavedLoginTool } from "./site-login";
export type { SpotifyAlbum, SpotifyArtist, SpotifyPlaylist, SpotifyShow, SpotifyTrack } from "./spotify-search";
export { default as spotifySearchTool } from "./spotify-search";
export type { StockNews, StockPrice, StockQuote } from "./stock-chart";
export { default as stockChartTool } from "./stock-chart";
export type { Task } from "./task-list";
export { default as taskListTool } from "./task-list";
export { listLanguagesTool, textTranslateTool } from "./text-translate";
// Re-export from shared constants (single source of truth)
export { ALWAYS_AVAILABLE_TOOLS, getMissingEnvVariables, isToolAvailable, TOOL_ENV_REQUIREMENTS, TOOL_ENV_REQUIREMENTS_OR } from "./tool-env-requirements";
export type { TrendingItem } from "./trending-media";
export { trendingMoviesTool, trendingTvTool } from "./trending-media";
export { default as updateDesignTool } from "./update-design";
export { default as updateDocumentTool } from "./update-document";
export { default as updateSlideTool } from "./update-slide";
export { saveSecretAsProviderKeyTool, setMcpServerSecretTool } from "./use-secret";
// Utils
export {
    batchArray,
    deduplicateByDomainAndUrl,
    deduplicateByUrl,
    extractDomain,
    formatError,
    haversineDistance,
    isDefined,
    safeJsonParse,
    sleep,
    truncateText,
    withRetry,
} from "./utilities";
export { default as videoGenerationTool } from "./video-generation";
export { default as videoSearchTool } from "./video-search";
export { default as visionAnalysisTool } from "./vision-analysis";
export { waitForPersonTool } from "./wait-for-person";
export { default as weatherTool } from "./weather";
export { default as webSearchTool } from "./web-search";
export { default as wolframAlphaTool } from "./wolfram-alpha";
export type { XPost } from "./x-search";
export { default as xSearchTool } from "./x-search";
export type { YouTubeVideo } from "./youtube-search";
export { default as youtubeSearchTool } from "./youtube-search";

/**
 * Tool name enum for type-safe tool references
 */
export enum ToolName {
    AcademicSearch = "academicSearch",
    // Moving the person's own chats in their sidebar
    ArrangeChats = "arrangeChats",

    // Asking the user mid-run
    AskUser = "askUser",
    // Browser Tools
    Browser = "browser",
    // Design Tools
    CanvasAI = "canvasAI",
    // Pull requests linked to the thread
    ChangeLabelsAndReviewers = "changeLabelsAndReviewers",
    // What is left of the person's limits and credits
    CheckLimits = "checkLimits",
    // Code Execution Tools
    CodeExecution = "codeExecution",
    CodeSearch = "codeSearch",
    // Finance Tools
    CoinData = "coinData",
    CoinDataByContract = "coinDataByContract",
    CoinOhlc = "coinOhlc",
    CompanySearch = "companySearch",

    // Proposing a reusable agent (a skill)
    CreateAgent = "createAgent",

    CreateDesign = "createDesign",
    // Document/Artifact Tools
    CreateDocument = "createDocument",

    // Presentation Tools
    CreatePresentation = "createPresentation",
    CurrencyConverter = "currencyConverter",
    DateTime = "dateTime",
    DeepfakeDetection = "deepfakeDetection",
    // Research Tools
    DeepResearch = "deepResearch",
    // Coding Agent Delegation
    DelegateToCodingAgent = "delegateToCodingAgent",
    // Sub-agent Delegation
    DelegateToSubAgent = "delegateToSubAgent",
    EditPullRequest = "editPullRequest",
    FileOperations = "fileOperations",
    // Location Tools
    FindPlace = "findPlace",

    // Travel Tools
    FlightTracker = "flightTracker",
    Forget = "forget",

    GithubSearch = "githubSearch",

    // Image Editing Tools
    ImageEditing = "imageEditing",
    // Image/Video/Music Generation Tools
    ImageGeneration = "imageGeneration",
    // Image/Video Search Tools
    ImageSearch = "imageSearch",

    // Keeping the chat open when its pull request merges
    KeepChatAfterMerge = "keepChatAfterMerge",
    // Knowledge Base Tools
    KnowledgeSearch = "knowledgeSearch",
    // Linking the chat to the issue it works on
    LinkIssue = "linkIssue",
    ListChats = "listChats",
    ListCurrencies = "listCurrencies",
    ListLanguages = "listLanguages",

    // Pull requests linked to the thread
    MergePullRequest = "mergePullRequest",

    // Sub-agent workers
    MessageWorker = "messageWorker",

    // Entertainment Tools
    MovieTvSearch = "movieTvSearch",
    MusicGeneration = "musicGeneration",

    NearbyPlacesSearch = "nearbyPlacesSearch",
    // People & Company Search Tools
    PeopleSearch = "peopleSearch",

    ReadFailingChecks = "readFailingChecks",
    ReadPullRequest = "readPullRequest",
    RedditSearch = "redditSearch",

    // Saving a fact the user asked to be remembered, and deleting one they asked to be forgotten
    Remember = "remember",
    // Generative UI Tools
    RenderUI = "renderUI",

    ReplyToReviewComment = "replyToReviewComment",

    // Asking the user for a secret, and spending it
    RequestSecret = "requestSecret",

    RerunFailedChecks = "rerunFailedChecks",
    ResolveReviewThread = "resolveReviewThread",

    // Content Tools
    Retrieve = "retrieve",

    SaveSecretAsProviderKey = "saveSecretAsProviderKey",
    // Memory Tools
    ScheduleFollowUp = "scheduleFollowUp",
    SearchMemory = "searchMemory",
    SearchPastChats = "searchPastChats",
    // Handing the person a secret made in the sandbox
    SendSecret = "sendSecret",
    SetMcpServerSecret = "setMcpServerSecret",
    // Sandbox Tools
    ShellExecution = "shellExecution",

    // Signing the browser in with a saved login
    SignInWithSavedLogin = "signInWithSavedLogin",

    SpotifySearch = "spotifySearch",

    StockChart = "stockChart",
    // Task Management Tools
    TaskList = "taskList",
    // Language Tools
    TextTranslate = "textTranslate",

    TrendingMovies = "trendingMovies",

    TrendingTv = "trendingTv",
    UnwatchPullRequest = "unwatchPullRequest",

    UpdateDesign = "updateDesign",
    UpdateDocument = "updateDocument",

    // Changing the chat's project
    UpdateProject = "updateProject",

    UpdateSlide = "updateSlide",
    VideoGeneration = "videoGeneration",

    VideoSearch = "videoSearch",

    // Vision / Analysis Tools
    VisionAnalysis = "visionAnalysis",
    // A background command on the person's computer waits for them
    WaitForPerson = "waitForPerson",

    // Information Tools
    WatchPullRequest = "watchPullRequest",
    Weather = "weather",

    // Search Tools
    WebSearch = "webSearch",
    // Computation Tools
    WolframAlpha = "wolframAlpha",
    XSearch = "xSearch",

    YoutubeSearch = "youtubeSearch",
}

/**
 * Get a summary of tool availability for logging/debugging.
 * Returns { available: string[], unavailable: { tool: string, missing: string[] }[] }.
 */
export const getToolAvailabilitySummary = (): {
    available: string[];
    unavailable: { missing: string[]; tool: string }[];
} => {
    const available: string[] = [];
    const unavailable: { missing: string[]; tool: string }[] = [];

    for (const toolName of Object.values(ToolName)) {
        // Use isToolAvailable() for consistent logic (handles browser dual-provider, etc.)
        if (isToolAvailable(toolName)) {
            available.push(toolName);
        } else {
            const missing = getMissingEnvVariables(toolName);

            unavailable.push({ missing, tool: toolName });
        }
    }

    return { available, unavailable };
};

/**
 * Get all available tools as a toolset.
 */
export const getAllTools = () => {
    return {
        [ToolName.AcademicSearch]: academicSearchTool,
        [ToolName.ArrangeChats]: arrangeChatsTool,
        [ToolName.AskUser]: askUserTool,
        [ToolName.Browser]: browserTool,
        [ToolName.CanvasAI]: canvasAITool,
        [ToolName.ChangeLabelsAndReviewers]: changeLabelsAndReviewersTool,
        [ToolName.CheckLimits]: checkLimitsTool,
        [ToolName.CodeExecution]: codeExecutionTool,
        [ToolName.CodeSearch]: codeSearchTool,
        [ToolName.CoinData]: coinDataTool,
        [ToolName.CoinDataByContract]: coinDataByContractTool,
        [ToolName.CoinOhlc]: coinOhlcTool,
        [ToolName.CompanySearch]: companySearchTool,
        [ToolName.CreateAgent]: createAgentTool,
        [ToolName.CreateDesign]: createDesignTool,
        [ToolName.CreateDocument]: createDocumentTool,
        [ToolName.CreatePresentation]: createPresentationTool,
        [ToolName.CurrencyConverter]: currencyConverterTool,
        [ToolName.DateTime]: datetimeTool,
        [ToolName.DeepfakeDetection]: deepfakeDetectionTool,
        [ToolName.DeepResearch]: deepResearchTool,
        [ToolName.DelegateToCodingAgent]: delegateToCodingAgentTool,
        [ToolName.DelegateToSubAgent]: delegateToSubAgentTool,
        [ToolName.EditPullRequest]: editPullRequestTool,
        [ToolName.FileOperations]: fileOperationsTool,
        [ToolName.FindPlace]: findPlaceTool,
        [ToolName.FlightTracker]: flightTrackerTool,
        [ToolName.Forget]: forgetTool,
        [ToolName.GithubSearch]: githubSearchTool,
        [ToolName.ImageEditing]: imageEditingTool,
        [ToolName.ImageGeneration]: imageGenerationTool,
        [ToolName.ImageSearch]: imageSearchTool,
        [ToolName.KeepChatAfterMerge]: keepChatAfterMergeTool,
        [ToolName.KnowledgeSearch]: knowledgeSearchTool,
        [ToolName.LinkIssue]: linkIssueTool,
        [ToolName.ListChats]: listChatsTool,
        [ToolName.ListCurrencies]: listCurrenciesTool,
        [ToolName.ListLanguages]: listLanguagesTool,
        [ToolName.MergePullRequest]: mergePullRequestTool,
        [ToolName.MessageWorker]: messageWorkerTool,
        [ToolName.MovieTvSearch]: movieTvSearchTool,
        [ToolName.MusicGeneration]: musicGenerationTool,
        [ToolName.NearbyPlacesSearch]: nearbyPlacesSearchTool,
        [ToolName.PeopleSearch]: peopleSearchTool,
        [ToolName.ReadFailingChecks]: readFailingChecksTool,
        [ToolName.ReadPullRequest]: readPullRequestTool,
        [ToolName.RedditSearch]: redditSearchTool,
        [ToolName.Remember]: rememberTool,
        [ToolName.RenderUI]: renderUITool,
        [ToolName.ReplyToReviewComment]: replyToReviewCommentTool,
        [ToolName.RequestSecret]: requestSecretTool,
        [ToolName.RerunFailedChecks]: rerunFailedChecksTool,
        [ToolName.ResolveReviewThread]: resolveReviewThreadTool,
        [ToolName.Retrieve]: retrieveTool,
        [ToolName.SaveSecretAsProviderKey]: saveSecretAsProviderKeyTool,
        [ToolName.ScheduleFollowUp]: scheduleFollowUpTool,
        [ToolName.SearchMemory]: searchMemoryTool,
        [ToolName.SearchPastChats]: searchPastChatsTool,
        [ToolName.SendSecret]: sendSecretTool,
        [ToolName.SetMcpServerSecret]: setMcpServerSecretTool,
        [ToolName.ShellExecution]: shellExecutionTool,
        [ToolName.SignInWithSavedLogin]: signInWithSavedLoginTool,
        [ToolName.SpotifySearch]: spotifySearchTool,
        [ToolName.StockChart]: stockChartTool,
        [ToolName.TaskList]: taskListTool,
        [ToolName.TextTranslate]: textTranslateTool,
        [ToolName.TrendingMovies]: trendingMoviesTool,
        [ToolName.TrendingTv]: trendingTvTool,
        [ToolName.UnwatchPullRequest]: unwatchPullRequestTool,
        [ToolName.UpdateDesign]: updateDesignTool,
        [ToolName.UpdateDocument]: updateDocumentTool,
        [ToolName.UpdateProject]: updateProjectTool,
        [ToolName.UpdateSlide]: updateSlideTool,
        [ToolName.VideoGeneration]: videoGenerationTool,
        [ToolName.VideoSearch]: videoSearchTool,
        [ToolName.VisionAnalysis]: visionAnalysisTool,
        [ToolName.WaitForPerson]: waitForPersonTool,
        [ToolName.WatchPullRequest]: watchPullRequestTool,
        [ToolName.Weather]: weatherTool,
        [ToolName.WebSearch]: webSearchTool,
        [ToolName.WolframAlpha]: wolframAlphaTool,
        [ToolName.XSearch]: xSearchTool,
        [ToolName.YoutubeSearch]: youtubeSearchTool,
    };
};

/**
 * Get search tools only.
 */
export const getSearchTools = () => {
    return {
        [ToolName.AcademicSearch]: academicSearchTool,
        [ToolName.CodeSearch]: codeSearchTool,
        [ToolName.CompanySearch]: companySearchTool,
        [ToolName.GithubSearch]: githubSearchTool,
        [ToolName.PeopleSearch]: peopleSearchTool,
        [ToolName.RedditSearch]: redditSearchTool,
        [ToolName.SpotifySearch]: spotifySearchTool,
        [ToolName.WebSearch]: webSearchTool,
        [ToolName.XSearch]: xSearchTool,
        [ToolName.YoutubeSearch]: youtubeSearchTool,
    };
};

/**
 * Get finance tools only.
 */
export const getFinanceTools = () => {
    return {
        [ToolName.CoinData]: coinDataTool,
        [ToolName.CoinDataByContract]: coinDataByContractTool,
        [ToolName.CoinOhlc]: coinOhlcTool,
        [ToolName.CurrencyConverter]: currencyConverterTool,
        [ToolName.StockChart]: stockChartTool,
    };
};

/**
 * Get entertainment tools only.
 */
export const getEntertainmentTools = () => {
    return {
        [ToolName.MovieTvSearch]: movieTvSearchTool,
        [ToolName.TrendingMovies]: trendingMoviesTool,
        [ToolName.TrendingTv]: trendingTvTool,
    };
};

/**
 * Get location tools only.
 */
export const getLocationTools = () => {
    return {
        [ToolName.FindPlace]: findPlaceTool,
        [ToolName.NearbyPlacesSearch]: nearbyPlacesSearchTool,
        [ToolName.Weather]: weatherTool,
    };
};

/**
 * Get utility tools only.
 */
export const getUtilityTools = () => {
    return {
        [ToolName.CheckLimits]: checkLimitsTool,
        [ToolName.DateTime]: datetimeTool,
        [ToolName.ListCurrencies]: listCurrenciesTool,
        [ToolName.ListLanguages]: listLanguagesTool,
        [ToolName.Retrieve]: retrieveTool,
        [ToolName.TextTranslate]: textTranslateTool,
    };
};
