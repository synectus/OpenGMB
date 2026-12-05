import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, memberships, notifications, om1AutoReplyTurnedOff, organizations, users, workspaceReplySettings, workspaces } from "@opengmb/db";
import { uniq } from "./testkit";

// OM1: a star rule whose posting was manual ("approve automatically, a person publishes") is switched
// off, because approving now posts. The migration's UPDATE has no workspace filter, so the test runs it
// inside a transaction it rolls back: a row another test file holds is changed only inside that
// transaction and nobody else ever sees it.
const NAME = "0103_om1_auto_approve_needs_auto_publish.sql";
const text = readFileSync(join(__dirname, "../../db/drizzle", NAME), "utf8");
// The CREATE TABLE and its foreign keys already ran in global setup; only the data part runs here.
const dataText = text.slice(text.indexOf("INSERT INTO"));
const statements = text.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean);
const dataStatements = dataText.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean);
const publicText = readFileSync(join(__dirname, "../../../oss/packages/db/drizzle/0014_om1_auto_approve_needs_auto_publish.sql"), "utf8");

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set");
const { db, sql } = createDb(url);
afterAll(async () => {
  await sql.end();
});

describe("OM1 auto-approve migration", () => {
  it("canary: the migration records, tells, then switches off", () => {
    expect(statements.length).toBe(6);
    expect(text).toContain('UPDATE "workspace_reply_settings"');
    expect(text.indexOf('INSERT INTO "om1_auto_reply_turned_off"')).toBeLessThan(text.indexOf('UPDATE "workspace_reply_settings"'));
  });

  it("switches off a rule with auto_publish off, keeps the others", async () => {
    const seen: Record<string, unknown>[] = [];
    let record: (typeof om1AutoReplyTurnedOff.$inferSelect)[] = [];
    let inbox: { userId: string; kind: string; link: string | null; title: string }[] = [];
    const ids = { owner: `u-${uniq()}`, admin: `u-${uniq()}`, manager: `u-${uniq()}`, workspace: "" };
    await db
      .transaction(async (tx) => {
        const [org] = await tx.insert(organizations).values({ name: `org-${uniq()}` }).returning();
        const ws = await tx
          .insert(workspaces)
          .values(["manual", "auto", "off"].map((n) => ({ orgId: org!.id, name: n })))
          .returning();
        const [manual, auto, off] = ws;
        const at = new Date();
        for (const [role, id] of [["owner", ids.owner], ["admin", ids.admin], ["manager", ids.manager]] as const) {
          await tx.insert(users).values({ id, name: role, email: `${id}@example.test` });
          await tx.insert(memberships).values({ orgId: org!.id, userId: id, role });
        }
        ids.workspace = manual!.id;
        await tx.insert(workspaceReplySettings).values([
          { workspaceId: manual!.id, orgId: org!.id, autoApproveMinStars: 5, autoPublish: false, autoApproveEnabledAt: at },
          { workspaceId: auto!.id, orgId: org!.id, autoApproveMinStars: 4, autoPublish: true, autoApproveEnabledAt: at },
          { workspaceId: off!.id, orgId: org!.id, autoApproveMinStars: null, autoPublish: false },
        ]);
        for (const st of dataStatements) await tx.execute(st as never);
        const rows = await tx.select().from(workspaceReplySettings);
        record = await tx.select().from(om1AutoReplyTurnedOff);
        inbox = await tx.select({ userId: notifications.userId, kind: notifications.kind, link: notifications.link, title: notifications.title }).from(notifications).where(eq(notifications.sourceId, manual!.id));
        for (const w of ws) seen.push(rows.find((r) => r.workspaceId === w.id)!);
        throw new Error("rollback");
      })
      .catch((e: Error) => {
        if (e.message !== "rollback") throw e;
      });
    const [manual, auto, off] = seen as (typeof workspaceReplySettings.$inferSelect)[];
    expect(manual).toMatchObject({ autoApproveMinStars: null, autoApproveEnabledAt: null, autoApproveEnabledBy: null, autoPublish: false });
    expect(auto).toMatchObject({ autoApproveMinStars: 4, autoPublish: true });
    expect(auto!.autoApproveEnabledAt).not.toBeNull();
    expect(off).toMatchObject({ autoApproveMinStars: null, autoPublish: false });
    expect(seen).toHaveLength(3);
    // the record keeps who turned it on and when, even though the live row no longer does
    expect(record.filter((r) => r.workspaceId === ids.workspace)).toMatchObject([{ autoApproveMinStars: 5 }]);
    expect(record.find((r) => r.workspaceId === ids.workspace)!.enabledAt).not.toBeNull();
    // owners and admins are told once; a manager is not
    expect(inbox.map((n) => n.userId).sort()).toEqual([ids.owner, ids.admin].sort());
    expect(inbox.every((n) => n.kind === "workspace.auto_replies_off" && n.link === `/settings/workspace?ws=${ids.workspace}` && n.title.includes("for manual "))).toBe(true);
    expect(publicText.slice(publicText.indexOf("INSERT INTO"))).toBe(dataText);
  });
});
