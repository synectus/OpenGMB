import { describe, expect, it } from "vitest";
import { GoogleApiError, GoogleRateLimitError, GoogleRetriesExhaustedError, GoogleTokenRefreshError, GoogleWritesDisabledError, GoogleOrgLimitError } from "../google/errors";
import { googleOutcome } from "./google-outcome";
import { workerSeverity } from "./samples";

describe("googleOutcome", () => {
  it("a success is ok", () => expect(googleOutcome(undefined)).toBe("ok"));
  it("a Google 5xx is failed", () => expect(googleOutcome(new GoogleApiError(503, {}))).toBe("failed"));
  it("a token refresh failing with 500 is failed", () => expect(googleOutcome(new GoogleTokenRefreshError(500, null))).toBe("failed"));
  it("Google answering 404, 403 or 429 means Google answered", () => {
    expect(googleOutcome(new GoogleApiError(404, {}))).toBe("ok");
    expect(googleOutcome(new GoogleApiError(403, {}))).toBe("ok");
    expect(googleOutcome(new GoogleRateLimitError(1000))).toBe("ok");
    expect(googleOutcome(new GoogleTokenRefreshError(400, { error: "invalid_grant" }))).toBe("ok");
  });
  it("no answer (network failure, timeout) is failed", () => {
    expect(googleOutcome(new TypeError("fetch failed", { cause: new Error("ECONNRESET") }))).toBe("failed");
    expect(googleOutcome(new TypeError("terminated", { cause: new Error("other side closed") }))).toBe("failed");
    expect(googleOutcome(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe("failed");
  });
  it("errors that are not from Google are not counted", () => {
    expect(googleOutcome(new GoogleWritesDisabledError("posts.create"))).toBeNull();
    expect(googleOutcome(new GoogleOrgLimitError(60_000))).toBeNull();
    expect(googleOutcome(new Error("x"))).toBeNull();
    expect(googleOutcome(new GoogleRetriesExhaustedError(3, new GoogleRateLimitError()))).toBeNull();
  });
});

describe("workerSeverity", () => {
  const now = new Date("2026-11-13T10:00:00Z");
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  it("none ever is null; 1 min is 0; 10 min is 1; 31 min is 2", () => {
    expect(workerSeverity(null, now)).toBeNull();
    expect(workerSeverity(ago(1), now)).toBe(0);
    expect(workerSeverity(ago(5), now)).toBe(0);
    expect(workerSeverity(ago(10), now)).toBe(1);
    expect(workerSeverity(ago(30), now)).toBe(1);
    expect(workerSeverity(ago(31), now)).toBe(2);
  });
});
