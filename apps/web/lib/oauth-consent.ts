import { KNOWN_CLIENT_HOSTS, normalizeToolsets, SELECTABLE_TOOLSETS, type ConnectableOrg, type SelectableToolset } from "@opengmb/core";

export function redirectHostOf(uri: string | null): string | null {
  if (!uri) return null;
  try {
    return new URL(uri).host;
  } catch {
    return null;
  }
}

/** Hostname without port against the short known list (spec: a warning, not a gate). */
export function isKnownClientHost(host: string): boolean {
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return (KNOWN_CLIENT_HOSTS as readonly string[]).includes(name);
}

export type ConsentChoice = { orgId: string; access: "read" | "write"; fullAutonomy: boolean; toolsets: SelectableToolset[] | null };

export function parseConsentChoice(
  form: { orgId?: unknown; access?: unknown; fullAutonomy?: unknown; toolsets?: unknown },
  orgs: readonly ConnectableOrg[],
): ConsentChoice | { error: "account" | "toolsets" } {
  const org = orgs.length === 1 ? orgs[0] : orgs.find((o) => o.orgId === form.orgId);
  if (!org) return { error: "account" };
  const access = form.access === "write" && !org.readOnly ? "write" : "read";
  // Absent means the form sent no choice: all sets. An empty or all-unknown list is refused (an app with only the core tools is not a choice a person means).
  let toolsets: SelectableToolset[] | null = null;
  if (Array.isArray(form.toolsets)) {
    const kept = SELECTABLE_TOOLSETS.filter((s) => (form.toolsets as unknown[]).includes(s));
    if (kept.length === 0) return { error: "toolsets" };
    toolsets = normalizeToolsets(kept);
  }
  return { orgId: org.orgId, access, fullAutonomy: access === "write" && (form.fullAutonomy === "on" || form.fullAutonomy === true), toolsets };
}
