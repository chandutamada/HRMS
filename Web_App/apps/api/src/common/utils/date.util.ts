import { BadRequestException } from '@nestjs/common';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Parse a date-only string (`YYYY-MM-DD`) or Date/ISO string into UTC midnight (`00:00:00.000Z`)
 * so Prisma `@db.Date` writes and lookups never shift across server timezones.
 */
export function parseDateOnlyUtc(input: string | Date): Date {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new BadRequestException('Invalid date value');
    }
    return new Date(Date.UTC(input.getUTCFullYear(), input.getUTCMonth(), input.getUTCDate()));
  }

  const trimmed = String(input ?? '').trim();
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      throw new BadRequestException(`Invalid calendar date: ${trimmed}`);
    }
    return parsed;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`Invalid date string: ${trimmed}`);
  }
  parsed.setUTCHours(0, 0, 0, 0);
  return parsed;
}

export function tryParseDateOnlyUtc(input: string | Date): Date | null {
  try {
    return parseDateOnlyUtc(input);
  } catch {
    return null;
  }
}

export function getIstTodayUtcMidnight(now: Date = new Date()): Date {
  const istDateString = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return new Date(`${istDateString}T00:00:00.000Z`);
}
