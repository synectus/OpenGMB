import type { StatusRow } from "./types";
import { STATUS } from "../config/status";

/** Shared by the status-history tests: a fixed "now" and a row builder addressed by slot number. */
export const NOW = new Date("2026-11-13T10:20:00Z");
export const SLOT = STATUS.slotMs;
/** Start of the 5-minute slot that `n` slots before the one containing NOW (n = 0 is NOW's own slot). */
export const slotAgo = (n: number) => new Date(Math.floor(NOW.getTime() / SLOT) * SLOT - n * SLOT);
export const row = (n: number, v: Partial<Omit<StatusRow, "slotStart">> = {}): StatusRow => ({
  slotStart: slotAgo(n),
  web: 0,
  worker: 0,
  database: 0,
  googleOk: 0,
  googleFailed: 0,
  ...v,
});
