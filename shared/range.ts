import type { AdvancedOptionsState } from '../src/types/options';

type Range = AdvancedOptionsState['timeRange'];

function seconds(value: string) {
  if (!/^\d{2}:[0-5]\d:[0-5]\d$/.test(value)) return NaN;
  const [h, m, s] = value.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

export function parseRange(range?: Range) {
  if (!range?.enabled) return { start: 0, end: Infinity };
  const start = range.start.trim();
  const end = range.end.trim();
  if (!start && !end) return null;
  const from = start ? seconds(start) : 0;
  const to = end ? seconds(end) : Infinity;
  return from < to ? { start: from, end: to } : null;
}

export function clipDuration(duration: number, range?: Range) {
  const clip = parseRange(range);
  return clip ? Math.max(0, Math.min(duration, clip.end) - clip.start) : 0;
}
