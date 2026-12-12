import { describe, expect, it } from "vitest";
import { afterCancel, composeHasWork, composeLocked, planSave, type SavedByZone } from "./compose-posts";

const g = (...zones: string[]) => zones.map((zone) => ({ zone, locationIds: [`l-${zone}`] }));
const own = (id: string, status = "draft") => ({ id, status, own: true });

describe("planSave (one post per zone across saves)", () => {
  it("a new compose makes a post per zone; saving again updates the same ones", () => {
    expect(planSave(g("A", "B"), {}, null).groups.map((x) => x.id)).toEqual([null, null]);
    const saved: SavedByZone = { A: own("p1"), B: own("p2") };
    expect(planSave(g("A", "B"), saved, null).groups.map((x) => x.id)).toEqual(["p1", "p2"]);
  });
  it("unticking a zone cancels the draft this compose made; ticking it again afterwards makes a fresh one, never two live", () => {
    const saved: SavedByZone = { A: own("p1"), B: own("p2") };
    const plan = planSave(g("A"), saved, null);
    expect(plan.cancel).toEqual([{ zone: "B", id: "p2" }]);
    // before any save in between, ticking B again finds its post and reuses it
    expect(planSave(g("A", "B"), saved, null).groups.map((x) => x.id)).toEqual(["p1", "p2"]);
    expect(planSave(g("A", "B"), saved, null).cancel).toEqual([]);
  });
  it("never cancels a post that was submitted, or one that was opened for editing", () => {
    expect(planSave(g("A"), { A: own("p1"), B: own("p2", "pending_approval") }, null).cancel).toEqual([]);
    expect(planSave(g("A"), { A: own("p1"), B: { id: "p3", status: "draft", own: false } }, null).cancel).toEqual([]);
  });
  it("a post already waiting for approval is skipped on save, a blocked one is retried", () => {
    const plan = planSave(g("A", "B"), { A: own("p1", "pending_approval"), B: own("p2", "blocked") }, null);
    expect(plan.groups.map((x) => [x.id, x.skip])).toEqual([["p1", true], ["p2", false]]);
  });
  it("a post already posted or scheduled is skipped too; when every zone is skipped the save changes nothing (the screen must not say saved)", () => {
    const plan = planSave(g("A", "B"), { A: own("p1", "scheduled"), B: own("p2", "pending_approval") }, null);
    expect(plan.groups.map((x) => x.skip)).toEqual([true, true]);
    expect(plan.groups.every((x) => x.skip)).toBe(true);
    expect(planSave(g("A", "B"), { A: own("p1", "scheduled"), B: own("p2") }, null).groups.map((x) => x.skip)).toEqual([true, false]);
  });
  it("a draft whose cancel was refused (changed elsewhere) is not tried again", () => {
    expect(planSave(g("A"), { A: own("p1"), B: own("p2", "left_as_is") }, null).cancel).toEqual([]);
  });
  it("the post opened for editing is reused when its zone is no longer picked, and for a mixed-zone post", () => {
    const opened = { A: { id: "orig", status: "draft", own: false } };
    expect(planSave(g("B", "C"), opened, "orig").groups.map((x) => x.id)).toEqual(["orig", null]);
    expect(planSave(g("A", "B"), {}, "orig").groups.map((x) => x.id)).toEqual(["orig", null]);
    expect(planSave(g("A", "B"), opened, "orig").groups.map((x) => x.id)).toEqual(["orig", null]);
  });
});

describe("composeLocked", () => {
  it("locks only when every picked zone's post is pending approval, so a failed zone can be fixed and retried", () => {
    expect(composeLocked(g("A", "B"), { A: own("p1", "pending_approval"), B: own("p2", "pending_approval") })).toBe(true);
    expect(composeLocked(g("A", "B"), { A: own("p1", "pending_approval"), B: own("p2", "blocked") })).toBe(false);
    expect(composeLocked(g("A", "B"), { A: own("p1", "pending_approval") })).toBe(false);
    expect(composeLocked([], {})).toBe(false);
    // after Post now every post is scheduled or sent: the form is done, not open for another save
    expect(composeLocked(g("A", "B"), { A: own("p1", "scheduled"), B: own("p2", "publishing") })).toBe(true);
    expect(composeLocked(g("A"), { A: own("p1", "published") })).toBe(true);
    expect(composeLocked(g("A"), { A: own("p1", "draft") })).toBe(false);
  });
});

describe("composeHasWork (the form is locked but Save and the location boxes stay usable while something is left to do)", () => {
  const sent: SavedByZone = { A: own("p1", "scheduled"), B: own("p2", "pending_approval") };
  it("nothing to do once every picked zone's post is sent in", () => {
    expect(composeHasWork(g("A", "B"), sent, null)).toBe(false);
  });
  it("an unticked zone's open draft, a blocked zone, or a re-ticked new zone is work", () => {
    expect(composeHasWork(g("A"), { ...sent, C: own("p3") }, null)).toBe(true); // draft to cancel
    expect(composeHasWork(g("A", "B"), { A: own("p1", "scheduled"), B: own("p2", "blocked") }, null)).toBe(true);
    expect(composeHasWork(g("A", "B", "C"), sent, null)).toBe(true); // a zone with no post yet
  });
  it("a draft left as it is (changed elsewhere) is no longer work", () => {
    expect(composeHasWork(g("A"), { A: own("p1", "scheduled"), C: own("p3", "left_as_is") }, null)).toBe(false);
  });
});

describe("afterCancel", () => {
  const saved: SavedByZone = { A: own("p1"), B: own("p2") };
  it("removes a cancelled draft", () => {
    expect(afterCancel(saved, "B", null)).toEqual({ A: own("p1") });
  });
  it("on CONFLICT leaves the post and never retries it", () => {
    const next = afterCancel(saved, "B", "CONFLICT: The post is pending_approval now");
    expect(next.B).toMatchObject({ id: "p2", status: "left_as_is" });
    expect(planSave(g("A"), next, null).cancel).toEqual([]);
  });
  it("on any other error (network, permission) the draft stays cancellable and reusable", () => {
    const next = afterCancel(saved, "B", "INTERNAL: fetch failed");
    expect(next.B).toMatchObject({ id: "p2", status: "draft" });
    expect(planSave(g("A"), next, null).cancel).toEqual([{ zone: "B", id: "p2" }]);
    expect(planSave(g("A", "B"), next, null).groups.map((x) => x.id)).toEqual(["p1", "p2"]);
  });
});
