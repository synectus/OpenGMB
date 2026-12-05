/** Community edition: every write action is classified in mcp-tool-meta.ts. */
export const PRIVATE_TITLE_OVERRIDES: Readonly<Record<string, string>> = {};

export const PRIVATE_DESTRUCTIVE_ACTIONS: readonly string[] = [];

export const PRIVATE_NON_DESTRUCTIVE_ACTIONS: readonly string[] = [];

export const PRIVATE_DIRECTORY_EXCLUDED: Readonly<Record<string, string>> = {};

export const PRIVATE_TOOLSET_OF_GROUP: Readonly<Record<string, "settings" | "reports">> = {};
