/** Test fixtures for the FX6 claim tests (shared and hosted-only files use the same ones). Not imported by product code. */
import { PgBoss } from "pg-boss";
import { eq } from "drizzle-orm";
import { locationImports, locations, memberships, organizations, users, workspaces, type Db } from "@opengmb/db";
import { seedMockGoogleConnection } from "../google/dev-seed";
import type { GoogleLocation } from "../google/client";
import { LOCATION_IMPORT_QUEUE, processLocationImport } from "./import";
import { LOCATION_MOVED_EMAIL_QUEUE } from "./moved-email";
import { setGoogleAccessProof } from "./claim";
import { LOCATION_CENTER_QUEUE } from "./center";
import { REVIEW_SYNC_QUEUE } from "../reviews/sync";
import { PERFORMANCE_SNAPSHOT_QUEUE } from "../performance/snapshot";

export const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
export const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
/** A Google location name nobody else's test uses. */
export const freshLocationName = () => `locations/9${Math.floor(Math.random() * 1e14)}${Date.now() % 1e4}`;
export const ACCOUNT = "accounts/700000000000000000001";

export async function startQueues(url: string): Promise<PgBoss> {
  setGoogleAccessProof(true); // these tests are about moves; the mock-mode default (no proof) has its own test
  process.env.GOOGLE_BUSINESS_API_MODE = "mock";
  const boss = new PgBoss(url);
  await boss.start();
  for (const q of [LOCATION_IMPORT_QUEUE, LOCATION_MOVED_EMAIL_QUEUE, REVIEW_SYNC_QUEUE, PERFORMANCE_SNAPSHOT_QUEUE, LOCATION_CENTER_QUEUE]) await boss.createQueue(q);
  return boss;
}

export type FixtureOrg = Awaited<ReturnType<ReturnType<typeof claimFixtures>["makeOrg"]>>;

export function claimFixtures(db: Db) {
  const mkUser = async (orgId: string, role: "owner" | "admin" | "manager", label: string) => {
    const id = `u-${uniq()}`;
    await db.insert(users).values({ id, name: label, email: `${id}@example.test`, emailVerified: true });
    await db.insert(memberships).values({ orgId, userId: id, role });
    return { id, email: `${id}@example.test` };
  };
  return {
    /** An org with one workspace, an owner, an admin, a manager and a mock Google connection. */
    async makeOrg() {
      const [org] = await db.insert(organizations).values({ name: `org-${uniq()}` }).returning();
      const orgId = org!.id;
      const [ws] = await db.insert(workspaces).values({ orgId, name: "W" }).returning();
      const [ws2] = await db.insert(workspaces).values({ orgId, name: "W2" }).returning();
      const owner = await mkUser(orgId, "owner", "Owner");
      const admin = await mkUser(orgId, "admin", "Admin");
      const manager = await mkUser(orgId, "manager", "Manager");
      const { connectionId } = await seedMockGoogleConnection(db, owner.email);
      return { orgId, ws: ws!.id, ws2: ws2!.id, owner, admin, manager, connectionId };
    },
    /** A location row, active and linked to the org's connection unless said otherwise. */
    async seedLocation(org: { orgId: string; ws: string; connectionId: string }, googleLocationId: string, o: Partial<typeof locations.$inferInsert> = {}) {
      const [row] = await db
        .insert(locations)
        .values({
          orgId: org.orgId,
          workspaceId: org.ws,
          name: `Loc ${googleLocationId}`,
          title: `Loc ${googleLocationId}`,
          googleLocationId,
          googleAccountName: ACCOUNT,
          connectionId: org.connectionId,
          status: "active",
          ...o,
        })
        .returning();
      return row!;
    },
    /** Request an import as `userId` and run the worker side with a fake Google that lists exactly `listed`. */
    async importAs(
      org: { orgId: string; ws: string; connectionId: string },
      userId: string,
      names: string[],
      o: { workspaceId?: string; listed?: string[]; exchangeToken?: (c: { id: string; refreshTokenEnc: string }) => Promise<unknown>; onlyIfStale?: boolean; ownClient?: boolean } = {},
    ) {
      const [req] = await db
        .insert(locationImports)
        .values({
          orgId: org.orgId,
          workspaceId: o.workspaceId ?? org.ws,
          connectionId: org.connectionId,
          requestedBy: userId,
          items: names.map((locationName) => ({ accountName: ACCOUNT, locationName, ...(o.onlyIfStale ? { onlyIfStale: true } : {}) })),
        })
        .returning();
      const listed = o.listed ?? names;
      const client = {
        listLocations: async () => ({ locations: listed.map((name) => ({ name, title: `Google ${name}` }) as GoogleLocation) }),
      };
      return { importId: req!.id, results: (await processLocationImport(db, req!.id, { ...(o.ownClient ? {} : { client }), exchangeToken: o.exchangeToken }))! };
    },
    row: async (id: string) => (await db.select().from(locations).where(eq(locations.id, id)))[0]!,
  };
}
