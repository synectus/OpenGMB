import { beforeEach, describe, expect, it, vi } from "vitest";
import { NoMembershipError } from "@opengmb/core";

// FX9: a signed-in user with no membership (account deleted, or removed) is a normal state the layout shows a page for.
// The two shell lookups must say nothing about it; any other failure still logs.
vi.mock("server-only", () => ({}));
const sessionActor = vi.fn();
vi.mock("./auth", () => ({ getDb: () => ({}), sessionActor: (id: string) => sessionActor(id) }));

import { brandingFor } from "./branding";
import { bellDataFor } from "./notifications";

const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
beforeEach(() => {
  warn.mockClear();
  sessionActor.mockReset();
});

describe("shell lookups for a user with no membership", () => {
  it("branding: null and no log", async () => {
    sessionActor.mockRejectedValue(new NoMembershipError());
    expect(await brandingFor("u1")).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
  it("bell: null and no log", async () => {
    sessionActor.mockRejectedValue(new NoMembershipError());
    expect(await bellDataFor("u1")).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
  it("any other failure still logs (canary: the quiet path is only for no membership)", async () => {
    sessionActor.mockRejectedValue(new Error("db down"));
    expect(await brandingFor("u1")).toBeNull();
    expect(await bellDataFor("u1")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
