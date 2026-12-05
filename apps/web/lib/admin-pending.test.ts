import { describe, expect, it } from "vitest";
import { MAX_TOKEN, openPending, pendingFor, pickValues, sealPending, PENDING_TTL_MS, type Pending } from "./admin-pending";

const SECRET = "test-secret-test-secret-test-secret";
const NOW = 1_800_000_000_000;
const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const pending: Pending = { key: "delete", orgId: ORG, values: { reason: "customer asked", confirmName: "Acme" }, armed: true };

describe("admin pending values (FX13a)", () => {
  it("comes back for the same admin, form and account once the code was accepted", () => {
    const token = sealPending(pending, "admin-1", NOW, SECRET)!;
    const open = openPending(token, "admin-1", NOW + 1000, SECRET);
    expect(open).toEqual(pending);
    expect(pendingFor(open, "delete", ORG)).toEqual(pending.values);
  });

  it("is not shown to another admin", () => {
    const token = sealPending(pending, "admin-1", NOW, SECRET)!;
    expect(openPending(token, "admin-2", NOW + 1000, SECRET)).toBeNull();
  });

  it("is not shown on another account or another form", () => {
    const open = openPending(sealPending(pending, "admin-1", NOW, SECRET)!, "admin-1", NOW, SECRET);
    expect(pendingFor(open, "delete", OTHER_ORG)).toBeNull();
    expect(pendingFor(open, "restore", ORG)).toBeNull();
    expect(pendingFor(open, "delete", null)).toBeNull();
  });

  it("is not shown before the code was accepted", () => {
    const open = openPending(sealPending({ ...pending, armed: false }, "admin-1", NOW, SECRET)!, "admin-1", NOW, SECRET);
    expect(open).not.toBeNull();
    expect(pendingFor(open, "delete", ORG)).toBeNull();
  });

  it("is ignored once the ten minutes are over", () => {
    const token = sealPending(pending, "admin-1", NOW, SECRET)!;
    expect(openPending(token, "admin-1", NOW + PENDING_TTL_MS - 1, SECRET)).not.toBeNull();
    expect(openPending(token, "admin-1", NOW + PENDING_TTL_MS, SECRET)).toBeNull();
  });

  it("is ignored when tampered with, signed with another secret, or malformed", () => {
    const token = sealPending(pending, "admin-1", NOW, SECRET)!;
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...pending, orgId: OTHER_ORG, u: "admin-1", exp: NOW + 5000 })).toString("base64url");
    expect(openPending(`${forged}.${mac}`, "admin-1", NOW, SECRET)).toBeNull();
    expect(openPending(token, "admin-1", NOW, "another-secret-another-secret-123456")).toBeNull();
    expect(openPending(`${body}.`, "admin-1", NOW, SECRET)).toBeNull();
    expect(openPending("garbage", "admin-1", NOW, SECRET)).toBeNull();
    expect(openPending(undefined, "admin-1", NOW, SECRET)).toBeNull();
  });

  it("keeps typed fields only: no framework fields, no files, capped", () => {
    const f = new FormData();
    f.set("$ACTION_REF_1", "x");
    f.set("reason", "r".repeat(2000));
    f.set("amountUsd", "5.00");
    f.set("file", new File(["a"], "a.txt"));
    const v = pickValues(f);
    expect(Object.keys(v).sort()).toEqual(["amountUsd", "reason"]);
    expect(v.reason).toHaveLength(600);
  });

  it("does not seal what would not fit in a cookie", () => {
    const big: Pending = { ...pending, values: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "x".repeat(600)])) };
    expect(sealPending(big, "admin-1", NOW, SECRET)).toBeNull();
    expect(sealPending({ ...pending, key: "k".repeat(101) }, "admin-1", NOW, SECRET)).toBeNull();
    expect(sealPending(pending, "admin-1", NOW, SECRET)!.length).toBeLessThanOrEqual(MAX_TOKEN);
  });

  it("a signature made without the pending label does not verify", async () => {
    const { createHmac } = await import("node:crypto");
    const body = Buffer.from(JSON.stringify({ ...pending, u: "admin-1", exp: NOW + 5000 })).toString("base64url");
    const bare = createHmac("sha256", SECRET).update(body).digest("base64url");
    expect(openPending(`${body}.${bare}`, "admin-1", NOW, SECRET)).toBeNull();
  });
});
