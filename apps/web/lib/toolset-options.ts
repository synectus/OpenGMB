import { SELECTABLE_TOOLSETS, actions, isCommunity, directoryActions, toolsetCounts } from "@opengmb/core";
import type { ToolsetOption } from "../components/toolset-picker";

/** The checkboxes for a server page: the selectable sets with how many tools each lists. An OAuth app counts the directory profile; a token counts every tool. */
export function toolsetOptions(profile: "token" | "app"): ToolsetOption[] {
  const counts = toolsetCounts(profile === "app" ? directoryActions(actions) : actions);
  return SELECTABLE_TOOLSETS.map((key) => ({ key, count: counts[key], helpKey: isCommunity() && key === "settings" ? "settingsCommunity" : key }));
}
