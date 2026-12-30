/**
 * `@earendil-works/pi-coding-agent` for a separately compiled plugin.
 *
 * Every export is Pi's own code or declaration. The list is what works in a process without Pi's session, model runtime
 * and terminal: a plugin that imports something else (AgentSession, ExtensionRunner, InteractiveMode, ...) does not
 * compile, instead of failing when it runs. scriptc compiles what a plugin reaches, so an unused export costs nothing.
 *
 * The few terminal components are for extensions that also draw. No host shows them (ctx.ui.custom, renderers), but the
 * rest of such an extension works.
 */

export type * from "pi-src/coding-agent/src/core/extensions/types.ts";
export {
	defineTool,
	isBashToolResult,
	isEditToolResult,
	isFindToolResult,
	isGrepToolResult,
	isLsToolResult,
	isPowerShellToolResult,
	isReadToolResult,
	isToolCallEventType,
	isWriteToolResult,
} from "pi-src/coding-agent/src/core/extensions/types.ts";

export { CONFIG_DIR_NAME, getAgentDir, VERSION } from "pi-src/coding-agent/src/config.ts";
export {
	calculateContextTokens,
	type CompactionResult,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	type FileOperations,
	findCutPoint,
	findTurnStartIndex,
	getLastAssistantUsage,
	serializeConversation,
	shouldCompact,
} from "pi-src/coding-agent/src/core/compaction/index.ts";
export { createEventBus, type EventBus, type EventBusController } from "pi-src/coding-agent/src/core/event-bus.ts";
export { convertToLlm } from "pi-src/coding-agent/src/core/messages.ts";
export type { ScopedModel } from "pi-src/coding-agent/src/core/model-resolver.ts";
export {
	type BranchSummaryEntry,
	buildContextEntries,
	buildSessionContext,
	type CompactionEntry,
	type CustomEntry,
	type CustomMessageEntry,
	type FileEntry,
	getLatestCompactionEntry,
	type ModelChangeEntry,
	type SessionContext,
	type SessionEntry,
	type SessionEntryBase,
	type SessionHeader,
	type SessionInfoEntry,
	type SessionMessageEntry,
	type SessionTreeNode,
	sessionEntryToContextMessages,
	type ThinkingLevelChangeEntry,
} from "pi-src/coding-agent/src/core/session-manager.ts";
export type { CompactionSettings, Settings } from "pi-src/coding-agent/src/core/settings-manager.ts";
export type { SlashCommandInfo } from "pi-src/coding-agent/src/core/slash-commands.ts";
export type { SourceInfo } from "pi-src/coding-agent/src/core/source-info.ts";
export { generateDiffString, generateUnifiedPatch } from "pi-src/coding-agent/src/core/tools/edit-diff.ts";
export {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLocalBashOperations,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
	formatSize,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
	type WriteOperations,
	type WriteToolInput,
	type WriteToolOptions,
	withFileMutationQueue,
} from "pi-src/coding-agent/src/core/tools/index.ts";
export { formatReadLineRange } from "pi-src/coding-agent/src/core/tools/render-utils.ts";
export type { ModelRegistry, ReadonlySessionManager, Theme } from "pi-src/coding-agent/src/pi-scriptc/plugin-views.ts";
export type { ThemeBg, ThemeColor } from "pi-src/coding-agent/src/pi-scriptc/plugin-views.ts";
export { parseFrontmatter, stripFrontmatter } from "pi-src/coding-agent/src/utils/frontmatter.ts";
export type { ModelRoute, ModelRouteReason, ModelRouteRequest } from "pi-src/coding-agent/src/core/virtual-models.ts";
export { BorderedLoader } from "pi-src/coding-agent/src/modes/interactive/components/bordered-loader.ts";
export { CustomEditor } from "pi-src/coding-agent/src/modes/interactive/components/custom-editor.ts";
export { DynamicBorder } from "pi-src/coding-agent/src/modes/interactive/components/dynamic-border.ts";
export { getMarkdownTheme, getSelectListTheme, getSettingsListTheme } from "pi-src/coding-agent/src/modes/interactive/theme/theme.ts";
export type { JsonAgentSessionEvent } from "pi-src/coding-agent/src/modes/index.ts";
export { createBashTool } from "./bash-tool.ts";
