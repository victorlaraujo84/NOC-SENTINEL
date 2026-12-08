export const SAO_PAULO_TIMEZONE = 'America/Sao_Paulo';

export interface ClockProvider {
  now(): Date;
}

export class SystemClock implements ClockProvider {
  now(): Date {
    return new Date();
  }
}

export class ControllableClock implements ClockProvider {
  private currentMs: number;

  constructor(initialIsoUtc = '2026-12-08T08:04:00.000Z') {
    this.currentMs = new Date(initialIsoUtc).getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  setNow(isoUtc: string): void {
    const parsed = new Date(isoUtc).getTime();
    if (!Number.isFinite(parsed)) {
      throw new Error(`Instante UTC inválido: ${isoUtc}`);
    }
    this.currentMs = parsed;
  }

  advanceMinutes(minutes: number): void {
    this.currentMs += minutes * 60_000;
  }
}

export function formatSaoPauloTime(isoUtc: string | Date): string {
  const date = typeof isoUtc === 'string' ? new Date(isoUtc) : isoUtc;
  if (!Number.isFinite(date.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: SAO_PAULO_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hour}:${minute} BRT`;
}

export function formatSaoPauloDateTime(isoUtc: string | Date): string {
  const date = typeof isoUtc === 'string' ? new Date(isoUtc) : isoUtc;
  if (!Number.isFinite(date.getTime())) return '—';
  const formatted = new Intl.DateTimeFormat('pt-BR', {
    timeZone: SAO_PAULO_TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return `${formatted} BRT`;
}

export function getSaoPauloCalendarParts(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SAO_PAULO_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const num = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value || '0', 10);

  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: num('hour') % 24,
    minute: num('minute'),
  };
}

/**
 * Resolves an absolute HH:MM wall-clock time in America/Sao_Paulo relative to a UTC instant,
 * handling midnight rollover cleanly (if HH:MM is earlier than reference wall-clock time,
 * schedules on the next calendar day in America/Sao_Paulo).
 */
export function resolveAbsoluteSaoPauloTimeToUtc(
  referenceUtc: Date,
  targetHour: number,
  targetMinute: number,
): Date {
  const ref = getSaoPauloCalendarParts(referenceUtc);
  const refMinutesOfDay = ref.hour * 60 + ref.minute;
  const targetMinutesOfDay = targetHour * 60 + targetMinute;

  // America/Sao_Paulo has UTC-3 standard time (no DST since 2019).
  // Build a UTC candidate using the exact Sao Paulo offset at reference time.
  const spOffsetMinutes = getSaoPauloOffsetMinutes(referenceUtc);
  const baseDayUtcMs = Date.UTC(ref.year, ref.month - 1, ref.day, 0, 0, 0, 0);
  const dayShift = targetMinutesOfDay <= refMinutesOfDay ? 1 : 0;
  const candidateMs =
    baseDayUtcMs +
    dayShift * 24 * 60 * 60_000 +
    (targetHour * 60 + targetMinute - spOffsetMinutes) * 60_000;

  return new Date(candidateMs);
}

/** Returns offset in minutes relative to UTC (e.g., -180 for BRT UTC-3). */
export function getSaoPauloOffsetMinutes(date: Date): number {
  const utcStr = date.toLocaleString('en-US', { timeZone: 'UTC' });
  const spStr = date.toLocaleString('en-US', { timeZone: SAO_PAULO_TIMEZONE });
  const utcTime = new Date(utcStr).getTime();
  const spTime = new Date(spStr).getTime();
  return Math.round((spTime - utcTime) / 60_000);
}

export function addMinutesUtc(baseUtc: Date | string, minutes: number): string {
  const ms = typeof baseUtc === 'string' ? new Date(baseUtc).getTime() : baseUtc.getTime();
  return new Date(ms + minutes * 60_000).toISOString();
}

export function diffMinutesUtc(targetIso: string, baseUtc: Date | string): number {
  const targetMs = new Date(targetIso).getTime();
  const baseMs = typeof baseUtc === 'string' ? new Date(baseUtc).getTime() : baseUtc.getTime();
  return Math.round((targetMs - baseMs) / 60_000);
}
