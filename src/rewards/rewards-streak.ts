import { addDays } from './rewards-time';

/**
 * Constância (health-record streak ladder).
 *
 * Days with a manual health record climb a ladder of goals, each inside its
 * own window: 5 days in 7 → 20 in 30 → 120 in 182 → 240 in 365. Reaching a
 * goal pays `target × base × 2^(cycle−1)` points and the next level's window
 * starts the following day. Missing a goal retries the same level in the next
 * window. After the yearly level the ladder restarts in a new cycle, with the
 * points doubled.
 *
 * Pure and deterministic: recomputed from the record days on every sync; the
 * idempotency key (cycle + level) guarantees each step pays at most once.
 */
export interface StreakLevel {
  key: 'week' | 'month' | 'semester' | 'year';
  label: string;
  windowDays: number;
  target: number;
}

export const STREAK_LEVELS: StreakLevel[] = [
  { key: 'week', label: 'Semanal', windowDays: 7, target: 5 },
  { key: 'month', label: 'Mensal', windowDays: 30, target: 20 },
  { key: 'semester', label: 'Semestral', windowDays: 182, target: 120 },
  { key: 'year', label: 'Anual', windowDays: 365, target: 240 },
];

/** Points-multiplier units for a level (× the rule's base points). */
export const streakUnits = (level: StreakLevel, cycle: number) => level.target * 2 ** (cycle - 1);

export interface StreakAchievement {
  cycle: number;
  level: StreakLevel;
  /** Day the goal was reached. */
  day: string;
  units: number;
}

export interface StreakState {
  achievements: StreakAchievement[];
  current: {
    cycle: number;
    levelIndex: number;
    level: StreakLevel;
    windowStart: string;
    windowEnd: string;
    progress: number;
    units: number;
  };
}

/**
 * @param days distinct YYYY-MM-DD keys with a manual record (any order)
 * @param startDay first day that counts (enrollment day)
 * @param today current day key
 */
export function computeStreak(
  days: Iterable<string>,
  startDay: string,
  today: string,
): StreakState {
  const sorted = [...new Set(days)].filter((d) => d >= startDay && d <= today).sort();
  const achievements: StreakAchievement[] = [];
  let cycle = 1;
  let levelIndex = 0;
  let start = startDay;
  let i = 0; // index into sorted, monotonic: windows never overlap

  for (;;) {
    const level = STREAK_LEVELS[levelIndex];
    const end = addDays(start, level.windowDays - 1);
    while (i < sorted.length && sorted[i] < start) i++;
    let count = 0;
    let reached: string | null = null;
    for (let j = i; j < sorted.length && sorted[j] <= end; j++) {
      count++;
      if (count === level.target) {
        reached = sorted[j];
        break;
      }
    }
    if (reached) {
      achievements.push({ cycle, level, day: reached, units: streakUnits(level, cycle) });
      start = addDays(reached, 1);
      levelIndex++;
      if (levelIndex === STREAK_LEVELS.length) {
        levelIndex = 0;
        cycle++;
      }
      continue;
    }
    if (end < today) {
      start = addDays(end, 1); // missed: same level, next window
      continue;
    }
    return {
      achievements,
      current: {
        cycle,
        levelIndex,
        level,
        windowStart: start,
        windowEnd: end,
        progress: count,
        units: streakUnits(level, cycle),
      },
    };
  }
}
