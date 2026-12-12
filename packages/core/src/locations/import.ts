import { and, eq, inArray, lte, ne } from "drizzle-orm";
import { z } from "zod";
import { googleConnections, locationImports, locations, workspaces, type Db, type Tx } from "@opengmb/db";
import { lockAuditChains, writeAudit } from "../audit";
import { requestReviewSync } from "../reviews/sync";
import { enqueueJob } from "../jobs";
import { PERFORMANCE_SNAPSHOT_QUEUE } from "../performance/snapshot";
import { tryEnqueueLocationCenter } from "./center";
import { createGoogleClient } from "../google/factory";
import type { GoogleLocation } from "../google/client";
import { addressSummary, fetchAllLocations } from "./google";
import { refreshLocationTimeZone } from "./time-zone";
import { claimStateFor, googleAccessIsProof, notifyLocationMoved, type ClaimState } from "./claim";
import { LOCATION_MOVED_EMAIL_QUEUE, type LocationMove } from "./moved-email";
import { deletedOrgIds } from "../account-state";
import { LOCATION_CLAIM } from "../config/location-claim";
import { recheckGoogleAccess } from "../google/access-recheck";
import { dateFormatForAddress, zoneForAddress } from "../time/zones";

export const LOCATION_IMPORT_QUEUE = "locations.import";

/** Most locations one `locations.import` call takes. Our choice: one worker job, one transaction. */
export const IMPORT_MAX_LOCATIONS = 100;

export const importItem = z.object({
  accountName: z.string().regex(/^accounts\/[^/\s]+$/, "accountName must look like accounts/{id}"),
  locationName: z
    .string()
    .regex(/^locations\/[^/\s]+$/, "locationName must look like locations/{id}"),
  /**
   * First-run setup picks a location for the person. A copy in another account is then moved only when it is confirmed stale
   * (or is the person's own other account); one that is merely listed for this Google account is left for the person to pick.
   */
  onlyIfStale: z.boolean().optional(),
});
export type ImportItem = z.infer<typeof importItem>;

export const importResult = z.object({
  locationName: z.string(),
  result: z.enum([
    "imported",
    "already_imported",
    "relinked",
    "exists_inactive",
    "reactivated",
    "taken_over",
    "conflict",
    "not_found",
  ]),
  locationId: z.string().nullable(),
  /** exists_inactive only: the client (workspace) this organization's removed copy is in, so the UI can say where to import it. */
  workspaceName: z.string().nullable().optional(),
  /**
   * conflict only: other_account (a copy in another account that was not moved: an automatic first-run import with onlyIfStale, a mock or sample Google whose listing proves nothing, or a stale copy that could not be confirmed), other_client (another client of
   * this organization holds it; workspaceName says which) or lost_race (someone else activated it at the same moment: try again).
   */
  reason: z.enum(["other_account", "other_client", "lost_race"]).optional(),
});
export type ImportResult = z.infer<typeof importResult>;

type Fetcher = {
  listLocations: Parameters<typeof fetchAllLocations>[0]["listLocations"];
};

/** The audit reason words for each way a location can be moved (`placed`: the new account's row, `released`: the old one's). */
const MOVE_AUDIT_WORDS = {
  stale: { placed: "stale_copy_elsewhere", released: "stale_copy_claimed_by_google_manager" },
  yours: { placed: "moved_by_same_person", released: "moved_by_same_person" },
  google: { placed: "google_access_elsewhere", released: "moved_by_google_access" },
} as const satisfies Record<ClaimState, { placed: string; released: string }>;

/**
 * Worker side of `locations.import`. Phase 1 calls Google with no transaction open: the stored
 * request names accounts and locations, and the details (title, phone, address) come from Google,
 * never from the client. Phase 2 is one short transaction that claims the still-pending request,
 * inserts the locations, writes an audit row per location (surface worker, requester in `after`)
 * and stores the per-location results. A Google failure throws before phase 2, changes nothing
 * and leaves the request pending so the job can be retried. Re-running a finished request is a
 * no-op.
 *
 * Per location: `imported`; `already_imported` (active in this workspace of this org already:
 * idempotent success); `relinked` (same, but its Google connection was removed, leaving connection_id
 * NULL: re-attached to the importing connection and re-synced; a location linked to another
 * existing connection of this org is never taken over); `reactivated` (this org had removed it, in the client picked: it comes back
 * with its history; in another client it is `exists_inactive` with that client's name); `taken_over` (FX6, FX13b: active in ANOTHER organization. The importer's own live Google listing returned it, which is the proof
 * of the right to manage it, so it is moved here whatever state the other copy is in; see ./claim.ts. The other copy is deactivated,
 * never deleted, its history stays, and both organizations get an audit row that names nothing of the other. When the
 * copy was healthy and not the importer's own, the other account's owners are also emailed, once, after the move commits); `exists_inactive` (this org removed it earlier, in a DIFFERENT client than the one picked: nothing changes, `workspaceName` says where, also when a claimable copy elsewhere is left in place);
 * `conflict` with a `reason` (other_client: another client of this org holds it; other_account: a healthy copy in another account that was not moved, which happens for an automatic first-run import (onlyIfStale), on a mock or sample Google (its listing proves nothing), or for a stale-looking copy whose staleness could not be confirmed; lost_race: the row was busy or taken at the same moment, retry); `not_found` (not
 * under the named account on this connection, which is also the proof that the importer manages it on Google).
 */
/** The Google primary category id to store, when Google sent one (a row keeps what it had otherwise). */
const categoryOf = (g: GoogleLocation): { primaryCategory?: string } =>
  g.categories?.primaryCategory?.name ? { primaryCategory: g.categories.primaryCategory.name } : {};

export async function processLocationImport(
  db: Db,
  importId: string,
  deps: { client?: Fetcher; exchangeToken?: (c: { id: string; refreshTokenEnc: string }) => Promise<unknown> } = {},
): Promise<ImportResult[] | null> {
  const [req] = await db.select().from(locationImports).where(eq(locationImports.id, importId));
  if (!req) {
    console.warn(`[locations.import] request ${importId} not found, skipping`);
    return null;
  }
  if (req.status !== "pending") return null;
  const items = z.array(importItem).parse(req.items);

  const fail = async (reason: string) => {
    await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(locationImports)
        .set({ status: "failed", results: { error: reason }, completedAt: new Date() })
        .where(and(eq(locationImports.id, importId), eq(locationImports.status, "pending")))
        .returning({ id: locationImports.id });
      if (!claimed) return;
      await writeAudit(tx, {
        orgId: req.orgId,
        actorUserId: null,
        actorType: "system",
        surface: "worker",
        action: "location_import.failed",
        entityType: "location_import",
        entityId: importId,
        after: { reason, requestedBy: req.requestedBy },
      });
    });
    return null;
  };

  const [conn] = req.connectionId
    ? await db
        .select()
        .from(googleConnections)
        .where(
          and(eq(googleConnections.id, req.connectionId), eq(googleConnections.orgId, req.orgId)),
        )
    : [];
  if (!conn) return fail("connection_removed");

  // Phase 1: Google, no transaction.
  const client = deps.client ?? createGoogleClient({ db, connection: conn });
  const byAccount = new Map<string, Map<string, GoogleLocation>>();
  for (const account of new Set(items.map((i) => i.accountName))) {
    const { locations: found } = await fetchAllLocations(client, account);
    byAccount.set(account, new Map(found.map((l) => [l.name, l])));
  }

  // FX6: another organization's copy whose Google access was flagged lost long enough to count as stale gets ONE token refresh
  // first (no transaction open; at most once an hour per connection). A refresh that works clears the flag, so a false
  // invalid_grant never lets a stranger take a working location.
  const staleCutoff = new Date(Date.now() - LOCATION_CLAIM.staleAfterDays * 24 * 60 * 60 * 1000);
  const flagged = await db
    .select({ id: googleConnections.id, refreshTokenEnc: googleConnections.refreshTokenEnc })
    .from(locations)
    .innerJoin(googleConnections, eq(googleConnections.id, locations.connectionId))
    .where(
      and(
        // Only locations the importer's own Google list returned: naming an arbitrary id must never make us use another org's credentials.
        inArray(
          locations.googleLocationId,
          items.filter((i) => byAccount.get(i.accountName)?.has(i.locationName)).map((i) => i.locationName),
        ),
        eq(locations.status, "active"),
        ne(locations.orgId, req.orgId),
        lte(googleConnections.accessLostAt, staleCutoff),
      ),
    );
  // Only invalid_grant proves a token dead. A timeout, 5xx or network error proves nothing: that connection is "unsure" and
  // its copy is not treated as stale in this import, so an outage at Google can never enable a takeover.
  const unsure = new Set<string>();
  for (const c of new Map(flagged.map((f) => [f.id, f])).values()) {
    if ((await recheckGoogleAccess(db, c, { exchange: deps.exchangeToken })) === "unknown") unsure.add(c.id);
  }

  // Phase 2: one short transaction.
  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(locationImports)
      .set({ status: "done", completedAt: new Date() })
      .where(and(eq(locationImports.id, importId), eq(locationImports.status, "pending")))
      .returning({ id: locationImports.id });
    if (!claimed) return null; // another run finished it first

    const ids = [...new Set(items.map((i) => i.locationName))];
    const activeRows = await tx
      .select({
        id: locations.id,
        orgId: locations.orgId,
        workspaceId: locations.workspaceId,
        googleLocationId: locations.googleLocationId,
        connectionId: locations.connectionId,
        connectionLostAt: locations.connectionLostAt,
      })
      .from(locations)
      .where(and(inArray(locations.googleLocationId, ids), eq(locations.status, "active")));
    // FX6: another organization's copy can change under us (its owner relinks, a second taker claims it, it is removed).
    // The audit chain locks of every organization involved are taken first, in a fixed order, before this transaction
    // writes any audit row (two takers going opposite ways would deadlock otherwise). The copy itself is locked later, in
    // `takeOver`, with NOWAIT: the old organization's own actions (relink, remove, disconnect) lock the row and then its
    // audit chain, the reverse of us, so waiting for the row while holding the chain could deadlock. A busy row means the
    // owner is acting on it right now: the import reports a lost race and nothing is retried.
    const active = activeRows;
    if (activeRows.some((a) => a.orgId !== req.orgId)) {
      await lockAuditChains(tx, [req.orgId, ...activeRows.map((a) => a.orgId)]);
    }
    const linked = new Set(
      (
        await tx
          .select({ id: googleConnections.id })
          .from(googleConnections)
          .where(eq(googleConnections.orgId, req.orgId))
      ).map((c) => c.id),
    );
    const inactiveHere = await tx
      .select({
        id: locations.id,
        googleLocationId: locations.googleLocationId,
        workspaceId: locations.workspaceId,
        workspaceName: workspaces.name,
      })
      .from(locations)
      .innerJoin(workspaces, eq(workspaces.id, locations.workspaceId))
      .where(
        and(
          inArray(locations.googleLocationId, ids),
          eq(locations.status, "inactive"),
          eq(locations.orgId, req.orgId),
        ),
      );

    // First reviews sync + performance backfill for a new or re-linked location, in this same
    // transaction: the jobs exist iff the change does. The worker (not this transaction) talks to Google.
    const queueInitialSyncs = async (x: Tx, locationId: string, trigger: string, g: GoogleLocation) => {
      // TZ1: the location's own time zone follows its address (a manual one is kept).
      const [row] = await x.select({ id: locations.id, orgId: locations.orgId, workspaceId: locations.workspaceId, timeZone: locations.timeZone, timeZoneSource: locations.timeZoneSource }).from(locations).where(eq(locations.id, locationId));
      if (row) await refreshLocationTimeZone(x, row, g.storefrontAddress);
      await requestReviewSync(x, {
        orgId: req.orgId,
        locationId,
        requestedBy: req.requestedBy,
        reason: { trigger, importId },
        audit: async (e) => {
          await writeAudit(x, {
            ...e,
            orgId: req.orgId,
            actorUserId: null,
            actorType: "system",
            surface: "worker",
          });
        },
      });
      // Otherwise the Performance page stays empty until the nightly snapshot (03:00 UTC).
      const perfJobId = await enqueueJob(x, PERFORMANCE_SNAPSHOT_QUEUE, {
        locationId,
        backfill: true,
      });
      // Coordinates are looked up once, as their own job, so a slow or failing lookup never touches the import.
      await tryEnqueueLocationCenter(x, { locationId, reason: "onboarding" });
      await writeAudit(x, {
        orgId: req.orgId,
        actorUserId: null,
        actorType: "system",
        surface: "worker",
        action: "performance.backfill_requested",
        entityType: "location",
        entityId: locationId,
        before: null,
        after: { jobId: perfJobId, trigger, importId },
      });
    };

    const first: { g: GoogleLocation | null } = { g: null };
    /**
     * Put the location in this organization: bring this organization's removed copy back, or insert a new row.
     * Returns null when the unique index says someone else holds it now (a lost race). Writes only through `x`, so a
     * caller that has already released another organization's copy can roll the release back with it.
     */
    const place = async (
      x: Tx,
      item: ImportItem,
      g: GoogleLocation,
      tookOver: ClaimState | null,
    ): Promise<{ result: ImportResult["result"]; id: string; workspaceName?: string } | null> => {
      const why = tookOver ? { reason: MOVE_AUDIT_WORDS[tookOver].placed } : {};
      const inactive = inactiveHere.find((a) => a.googleLocationId === item.locationName);
      // Removed here earlier, but in another client than the one picked: it is not brought back into the wrong client.
      if (inactive && inactive.workspaceId !== req.workspaceId) {
        return { result: "exists_inactive", id: inactive.id, workspaceName: inactive.workspaceName };
      }
      if (inactive) {
        // This organization removed it earlier: bring it back with its history. A savepoint, so losing a race
        // to the unique index reports a conflict instead of aborting the whole import.
        try {
          await x.transaction(async (sp) => {
            await sp
              .update(locations)
              .set({
                status: "active",
                connectionId: conn.id,
                connectionLostAt: null,
                connectionLostAccountId: null,
                googleAccountName: item.accountName,
                ...categoryOf(g),
                updatedAt: new Date(),
              })
              .where(eq(locations.id, inactive.id));
          });
        } catch (e) {
          const code = (e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code;
          if (code !== "23505") throw e;
          return null;
        }
        await writeAudit(x, {
          orgId: req.orgId,
          actorUserId: null,
          actorType: "system",
          surface: "worker",
          action: tookOver ? "location.claimed" : "location.reactivated",
          entityType: "location",
          entityId: inactive.id,
          before: { status: "inactive" },
          after: {
            status: "active",
            connectionId: conn.id,
            importId,
            requestedBy: req.requestedBy,
            ...why,
          },
        });
        await queueInitialSyncs(x, inactive.id, tookOver ? "location_claim" : "location_reactivate", g);
        return { result: tookOver ? "taken_over" : "reactivated", id: inactive.id };
      }
      const [row] = await x
        .insert(locations)
        .values({
          orgId: req.orgId,
          workspaceId: req.workspaceId,
          name: g.title,
          title: g.title,
          googleLocationId: item.locationName,
          googleAccountName: item.accountName,
          connectionId: conn.id,
          phone: g.phoneNumbers?.primaryPhone ?? null,
          addressSummary: addressSummary(g),
          ...categoryOf(g),
          status: "active",
          importedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning();
      if (!row) return null; // lost a race with another import; the partial unique index decided
      await writeAudit(x, {
        orgId: req.orgId,
        actorUserId: null,
        actorType: "system",
        surface: "worker",
        action: tookOver ? "location.claimed" : "location.import",
        entityType: "location",
        entityId: row.id,
        before: null,
        after: {
          ...why,
          googleLocationId: row.googleLocationId,
          googleAccountName: row.googleAccountName,
          title: row.title,
          workspaceId: row.workspaceId,
          connectionId: conn.id,
          importId,
          requestedBy: req.requestedBy,
        },
      });
      await queueInitialSyncs(x, row.id, tookOver ? "location_claim" : "location_import", g);
      first.g ??= g;
      return { result: tookOver ? "taken_over" : "imported", id: row.id };
    };

    /**
     * Move another organization's active copy to this one. The row is locked NOWAIT and re-read as active, the claim is
     * decided on that locked row, then it is released (only one taker ever releases it) and placed here. All in one
     * savepoint: if anything fails, the release, its audit row and its notification roll back with it, and the old
     * organization keeps its location. Lock busy (55P03), deadlock (40P01), no longer active or a lost placement all
     * report `lost_race`; a copy that is not claimable reports `other_account`.
     */
    class ClaimLost extends Error {}
    type Outcome =
      | { result: ImportResult["result"]; id: string; workspaceName?: string }
      | { result: "conflict"; reason: NonNullable<ImportResult["reason"]> };
    const takeOver = async (act: (typeof active)[number], item: ImportItem, g: GoogleLocation): Promise<Outcome> => {
      try {
        return await tx.transaction(async (sp) => {
          const [locked] = await sp
            .select({
              id: locations.id,
              orgId: locations.orgId,
              name: locations.name,
              connectionId: locations.connectionId,
              connectionLostAt: locations.connectionLostAt,
            })
            .from(locations)
            .where(and(eq(locations.id, act.id), eq(locations.status, "active")))
            .for("update", { noWait: true });
          if (!locked) throw new ClaimLost();
          // FX13b: the importer's own live Google listing returned this location (checked above, `g`), which is the proof. A copy
          // that is neither stale nor the importer's own account is moved on that proof alone (`google`). A stale claim that
          // could not be confirmed (the old connection's token refresh failed for a reason other than invalid_grant) is not
          // worded as stale: it falls back to the Google-access claim.
          let claim = await claimStateFor(sp, req.requestedBy, req.orgId, locked);
          const unconfirmed = claim === "stale" && !!locked.connectionId && unsure.has(locked.connectionId);
          if (unconfirmed) claim = googleAccessIsProof() ? "google" : null;
          if (!claim) return { result: "conflict", reason: unconfirmed ? "lost_race" : "other_account" } satisfies Outcome;
          // An automatic import never moves a healthy copy on Google access alone: the person has to pick it.
          if (item.onlyIfStale && claim === "google") return { result: "conflict", reason: "other_account" } satisfies Outcome;
          // Our own removed copy sits in another client: say where, and release nothing.
          const elsewhere = inactiveHere.find((a) => a.googleLocationId === item.locationName && a.workspaceId !== req.workspaceId);
          if (elsewhere) return { result: "exists_inactive", id: elsewhere.id, workspaceName: elsewhere.workspaceName };
          const at = new Date();
          const [released] = await sp
            .update(locations)
            .set({ status: "inactive", updatedAt: at })
            .where(and(eq(locations.id, act.id), eq(locations.status, "active")))
            .returning({ id: locations.id });
          if (!released) throw new ClaimLost();
          // The old copy keeps its history; it just stops being the active one. Each organization's audit log
          // gets a row that names nothing of the other. When the importer owns both accounts it was their own move: say so.
          await writeAudit(sp, {
            orgId: act.orgId,
            actorUserId: claim === "yours" ? req.requestedBy : null,
            actorType: claim === "yours" ? "user" : "system",
            surface: "worker",
            action: "location.released_by_claim",
            entityType: "location",
            entityId: act.id,
            before: { status: "active" },
            after: {
              status: "inactive",
              reason: MOVE_AUDIT_WORDS[claim].released,
            },
          });
          await notifyLocationMoved(sp, {
            orgId: act.orgId,
            locationId: act.id,
            locationName: locked.name,
            claim,
            at,
            actorUserId: req.requestedBy,
            orgDeleted: (await deletedOrgIds(sp, [act.orgId])).has(act.orgId),
          });
          const placed = await place(sp, item, g, claim);
          if (!placed || placed.result === "exists_inactive") throw new ClaimLost(); // roll the release back
          // The email is a job queued in this same savepoint: it exists iff the move commits, and a retry delivers it.
          if (claim === "google") await enqueueJob(sp, LOCATION_MOVED_EMAIL_QUEUE, { orgId: act.orgId, locationId: act.id, locationName: locked.name, importId } satisfies LocationMove);
          return placed;
        });
      } catch (e) {
        const code = (e as { code?: string }).code ?? (e as { cause?: { code?: string } }).cause?.code;
        if (e instanceof ClaimLost || code === "55P03" || code === "40P01") return { result: "conflict", reason: "lost_race" };
        throw e;
      }
    };

    const results: ImportResult[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.locationName)) continue; // duplicate entry in the request
      seen.add(item.locationName);
      const out = (
        result: ImportResult["result"],
        locationId: string | null = null,
        extra: { workspaceName?: string; reason?: NonNullable<ImportResult["reason"]> } = {},
      ) => results.push({ locationName: item.locationName, result, locationId, ...extra });

      const g = byAccount.get(item.accountName)?.get(item.locationName);
      if (!g) {
        out("not_found");
        continue;
      }
      const act = active.find((a) => a.googleLocationId === item.locationName);
      if (act && act.orgId !== req.orgId) {
        const o = await takeOver(act, item, g);
        if (o.result === "conflict") out("conflict", null, { reason: (o as { reason: NonNullable<ImportResult["reason"]> }).reason });
        else out(o.result, (o as { id: string }).id, "workspaceName" in o && o.workspaceName ? { workspaceName: o.workspaceName } : {});
        continue;
      }
      if (act) {
        if (act.workspaceId !== req.workspaceId) {
          const [w] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, act.workspaceId));
          out("conflict", null, { reason: "other_client", ...(w ? { workspaceName: w.name } : {}) });
        }
        else if (act.connectionId && linked.has(act.connectionId)) out("already_imported", act.id);
        else {
          // Orphaned: its connection was disconnected. Re-attach it to this one.
          await tx
            .update(locations)
            .set({
              connectionId: conn.id,
              connectionLostAt: null,
              connectionLostAccountId: null,
              googleAccountName: item.accountName,
              ...categoryOf(g),
              updatedAt: new Date(),
            })
            .where(eq(locations.id, act.id));
          await writeAudit(tx, {
            orgId: req.orgId,
            actorUserId: null,
            actorType: "system",
            surface: "worker",
            action: "location.relinked",
            entityType: "location",
            entityId: act.id,
            before: { connectionId: act.connectionId },
            after: {
              connectionId: conn.id,
              googleAccountName: item.accountName,
              importId,
              requestedBy: req.requestedBy,
            },
          });
          await queueInitialSyncs(tx, act.id, "location_relink", g);
          out("relinked", act.id);
        }
        continue;
      }
      const placed = await place(tx, item, g, null);
      if (placed) out(placed.result, placed.id, placed.workspaceName ? { workspaceName: placed.workspaceName } : {});
      else out("conflict", null, { reason: "lost_race" });
    }
    // F4: the workspace's time zone and date format default from its first location's address,
    // once each, and only while nobody has chosen them (a manual choice or an earlier derivation
    // is never overwritten).
    const region = first.g?.storefrontAddress?.regionCode;
    const zone = zoneForAddress(region, first.g?.storefrontAddress?.administrativeArea);
    const format = dateFormatForAddress(region);
    for (const [field, value] of [
      ["timeZone", zone],
      ["dateFormat", format],
    ] as const) {
      if (!value) continue;
      const [set] = await tx
        .update(workspaces)
        .set(
          field === "timeZone"
            ? { timeZone: value, timeZoneSource: "derived" }
            : { dateFormat: value as NonNullable<typeof format>, dateFormatSource: "derived" },
        )
        .where(
          and(
            eq(workspaces.id, req.workspaceId),
            eq(field === "timeZone" ? workspaces.timeZoneSource : workspaces.dateFormatSource, "default"),
          ),
        )
        .returning({ id: workspaces.id });
      if (set) {
        await writeAudit(tx, {
          orgId: req.orgId,
          actorUserId: null,
          actorType: "system",
          surface: "worker",
          action: field === "timeZone" ? "workspace.time_zone_derived" : "workspace.date_format_derived",
          entityType: "workspace",
          entityId: req.workspaceId,
          before: null,
          after: { [field]: value, importId },
        });
      }
    }
    await tx.update(locationImports).set({ results }).where(eq(locationImports.id, importId));
    await writeAudit(tx, {
      orgId: req.orgId,
      actorUserId: null,
      actorType: "system",
      surface: "worker",
      action: "location_import.completed",
      entityType: "location_import",
      entityId: importId,
      after: { requestedBy: req.requestedBy, results },
    });
    return results;
  });
}
