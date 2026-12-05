/** A part of the service that is drawn. "google" is the upstream Google Business Profile API. */
export type PartKey = "web" | "worker" | "database" | "google";
/** 0 operational, 1 degraded, 2 down. */
export type PartSeverity = 0 | 1 | 2;
/** not_recorded: an incident of nothing being recorded overlaps the bar (the service may have been down). */
export type BarState = "operational" | "degraded" | "down" | "no_data" | "not_recorded";
export type Bar = { start: string; end: string; state: BarState };
export type IncidentState = "degraded" | "down" | "not_recorded";
export type Incident = {
  part: PartKey | "all";
  /** True for the Google row: the cause is upstream of us. */
  upstream: boolean;
  state: IncidentState;
  start: string;
  /** Null while ongoing. */
  end: string | null;
};
/** One 5-minute slot. Part values are null when that observer wrote nothing. Counts never leave core. */
export type StatusRow = {
  slotStart: Date;
  web: number | null;
  worker: number | null;
  database: number | null;
  googleOk: number;
  googleFailed: number;
};
