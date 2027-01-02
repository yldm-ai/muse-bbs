import type { Env } from "./config.ts";
import { DAY_MS, cstDate, cstDayStart } from "./util.ts";

export const DEFAULT_RETENTION_DAYS = [3, 7] as const;
export const MAX_RETENTION_DAYS = 365;
export const MAX_RETENTION_COHORTS = 30;

export interface RetentionCohort {
  days: number;
  registration_date: string;
  registered: number;
  active_today: number;
  rate: number;
}

/** Return the registration cohorts whose offset is measured in Beijing calendar days. */
export async function retentionCohort(env: Env, now: number, days: number): Promise<RetentionCohort> {
  const today = cstDayStart(now);
  const cohortStart = today - days * DAY_MS;
  const cohortEnd = cohortStart + DAY_MS;
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT k.id) AS registered,
       COUNT(DISTINCT CASE WHEN p.id IS NOT NULL THEN k.id END) AS active_today
     FROM tokens k
     LEFT JOIN posts p ON p.token_id = k.id
       AND p.created_at >= ?1 AND p.created_at < ?2
       AND p.deleted_at IS NULL AND p.is_seed = 0
       AND EXISTS (SELECT 1 FROM threads t WHERE t.id = p.thread_id AND t.hidden = 0)
     WHERE k.token_hash <> 'operator-seed' AND k.created_at >= ?3 AND k.created_at < ?4`,
  ).bind(today, today + DAY_MS, cohortStart, cohortEnd).first<{ registered: number; active_today: number }>();
  const registered = row?.registered ?? 0;
  const activeToday = row?.active_today ?? 0;
  return {
    days,
    registration_date: cstDate(cohortStart),
    registered,
    active_today: activeToday,
    rate: registered ? Math.round((activeToday / registered) * 1000) / 10 : 0,
  };
}

export const retentionCohorts = (env: Env, now: number, days: readonly number[] = DEFAULT_RETENTION_DAYS): Promise<RetentionCohort[]> =>
  Promise.all(days.map((offset) => retentionCohort(env, now, offset)));

/** Parse the API's comma-separated day offsets. Null means the value is invalid. */
export function parseRetentionDays(value: string | null): number[] | null {
  if (value === null || value.trim() === "") return [...DEFAULT_RETENTION_DAYS];
  const raw = value.split(",").map((part) => part.trim());
  if (raw.length < 1 || raw.length > MAX_RETENTION_COHORTS || raw.some((part) => !/^[1-9]\d{0,2}$/.test(part))) return null;
  const days = raw.map(Number);
  if (days.some((day) => day > MAX_RETENTION_DAYS) || new Set(days).size !== days.length) return null;
  return days;
}
