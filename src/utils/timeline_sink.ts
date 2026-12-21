/**
 * Lightweight sink so skills (e.g. `explore_for`) can emit compact structured metrics
 * into the active run's `timeline.ndjson` without coupling skills to filesystem paths.
 */

export type TimelineEventSink = (entry: Record<string, unknown>) => void;

let activeSink: TimelineEventSink | null = null;

export function setTimelineSink(sink: TimelineEventSink | null): void {
  activeSink = sink;
}

export function emitTimelineEvent(kind: string, payload: Record<string, unknown>): void {
  if (!activeSink) return;
  try {
    activeSink({ at: new Date().toISOString(), kind, ...payload });
  } catch {
    // Metrics must never break skill execution.
  }
}
