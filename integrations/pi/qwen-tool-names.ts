import {
  createReadToolDefinition, createBashToolDefinition, createEditToolDefinition,
  createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition,
  createLsToolDefinition, getAgentDir, SettingsManager, DEFAULT_MAX_BYTES, truncateHead, truncateLine, formatSize, type ExtensionAPI, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { activateCanonicalTools, canonicalToolName, canonicalizeToolMessages } from "./qwen-tool-names.mjs";
import { withSearchWrappers } from "./qwen-shell-search-wrappers.mjs";
import { withFilesOnlySearch } from "./qwen-files-only-search.mjs";
import { readIndexedTextPage } from "./qwen-indexed-read.mjs";
import { findPaths, searchContents, searchExecutable } from "./qwen-dedicated-search.mjs";

const searchFormatting = { DEFAULT_MAX_BYTES, truncateHead, truncateLine, formatSize };

type ToolSettings = {
  autoResizeImages: boolean;
  commandPrefix?: string;
  shellPath?: string;
  defaultTools?: string[];
};
function toolSettings(ctx: ExtensionContext & { getQwenToolSettings?: () => ToolSettings | undefined }): ToolSettings {
  const current = ctx.getQwenToolSettings?.();
  if (current) return current;
  // Compatibility with SDKs that do not expose the running session's settings.
  const settings = SettingsManager.create(ctx.cwd, process.env.PI_CODING_AGENT_DIR, { projectTrusted: ctx.isProjectTrusted() });
  return { autoResizeImages: settings.getImageAutoResize(), commandPrefix: settings.getShellCommandPrefix(),
    shellPath: settings.getShellPath(), defaultTools: settings.getDefaultTools() };
}

const namedGuidance = (text: string) => text.replace(/\b(read|bash|edit|write|grep|find|ls)\b/g, canonicalToolName);
const filenameSearch = (definition, cwd: string) => {
  const managedRg = join(getAgentDir(), "bin", process.platform === "win32" ? "rg.exe" : "rg");
  return withFilesOnlySearch(definition, { cwd, rgPath: existsSync(managedRg) ? managedRg : "rg" });
};
const searchGuidelines = [
  "Use search_file_contents for repository text searches. Start with a relevant path, literal: true for exact paths/symbols/errors, context: 0 and limit: 50; request context around the relevant matches afterward.",
  "Use find_files for filename discovery. Narrow the directory and glob before widening a search to a whole repository collection.",
  "For matching filenames only, use search_file_contents with files_only: true. For multiple exclusions or ignored build files, use run_shell_command with rg -l -F, traversal exclusions using repeated -g flags, and an explicit timeout (20 seconds initially). The native search tool has one glob filter and no include-ignored option.",
  "Exclude irrelevant directories before scanning. A downstream grep -v filters results after the files were read; head bounds displayed output, not the cost of finding it. --include='*' excludes nothing. Search relevant build files explicitly when needed.",
];
const shellGuidelines = [
  "Use run_shell_command for builds, tests, version control and other shell operations. Prefer search_file_contents, find_files and list_directory for ordinary repository inspection.",
  "Shell grep and find use the qualified native Rust engines when built; unsupported searches retain GNU behavior. Prefer search_file_contents and find_files for repository inspection, or explicit rg/fd when GNU compatibility is unnecessary.",
  ...searchGuidelines.slice(2),
];

// Delegate to the installed SDK definitions. This preserves schemas, rendering,
// cancellation, truncation, image support and the SDK's shared file-mutation queue.
export default function namedTools(pi: ExtensionAPI) {
  const factories = [createReadToolDefinition, createBashToolDefinition, createEditToolDefinition,
    createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition];
  for (const createDefinition of factories) {
    const original = createDefinition(process.cwd());
    const definition = original.name === "grep" ? filenameSearch(original, process.cwd()) : original;
    const guidelines = definition.name === "grep" ? searchGuidelines : definition.name === "bash" ? shellGuidelines : [];
    pi.registerTool({
      ...definition,
      name: canonicalToolName(definition.name),
      description: definition.description + (guidelines.length ? " " + guidelines[0] : ""),
      promptSnippet: definition.name === "bash" ? "Run builds, tests, version-control commands and other shell operations"
        : definition.name === "grep" ? "Search repository text using ripgrep with a narrow path, optional literal pattern and bounded matches"
        : definition.promptSnippet && namedGuidance(definition.promptSnippet),
      promptGuidelines: [...(definition.promptGuidelines?.map(namedGuidance) ?? []), ...guidelines],
      execute: async (id, params, signal, onUpdate, ctx) => {
        if (definition.name === "read" && ctx.model?.provider === "qwen-r9700" && process.platform === "linux") {
          const page = await readIndexedTextPage(params, ctx.cwd, signal, searchFormatting);
          if (page) return page;
        }
        // Other platforms, missing local tools, and unusual numeric inputs keep
        // the SDK's platform-specific resolution, download, and error handling.
        if (process.platform === "linux" && ctx.model?.provider === "qwen-r9700" &&
            (definition.name === "find" || (definition.name === "grep" && !params.files_only)) &&
            (params.limit === undefined || Number.isSafeInteger(params.limit) && params.limit > 0) &&
            (params.context === undefined || Number.isSafeInteger(params.context))) {
          const find = definition.name === "find";
          const binary = searchExecutable(find ? "fd" : "rg", getAgentDir());
          if (binary) return (find ? findPaths : searchContents)(binary, params, ctx.cwd, signal, searchFormatting);
        }
        // The session applies /settings immediately and reloads external edits on /reload.
        const settings = ["read", "bash"].includes(definition.name) ? toolSettings(ctx) : undefined;
        const options = definition.name === "read" ? { autoResizeImages: settings!.autoResizeImages }
          : definition.name === "bash" ? { commandPrefix: settings!.commandPrefix, shellPath: settings!.shellPath,
              spawnHook: ctx.model?.provider === "qwen-r9700"
                ? (context) => withSearchWrappers(context, settings!.shellPath) : undefined } : undefined;
        const native = createDefinition(ctx.cwd, options);
        const delegate = definition.name === "grep" ? filenameSearch(native, ctx.cwd) : native;
        return delegate.execute(id, params, signal, onUpdate, ctx);
      },
    });
  }
  pi.on("session_start", async (_event, ctx) => {
    // Respect explicit CLI tool disabling. Otherwise migrate old native defaults
    // that the launcher has removed from the registry before extension startup.
    const disabledDefaults = process.argv.some((arg) => ["--no-tools", "-nt", "--no-builtin-tools", "-nbt"].includes(arg));
    const defaults = disabledDefaults ? [] : toolSettings(ctx).defaultTools ?? ["read", "bash", "edit", "write"];
    activateCanonicalTools(pi, defaults);
  });
  pi.on("session_switch", async () => activateCanonicalTools(pi));
  pi.on("context", async (event) => {
    const messages = canonicalizeToolMessages(event.messages);
    return messages === event.messages ? undefined : { messages };
  });
}
