import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';

export const RULES = 'points-v1';
export const REWARD = 20n;
export const MAX_POINTS = 9223372036854775807n;
export const engagementId = () => randomBytes(16).toString('hex');
export const dayDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
export const dayText = (date: Date) => date.toISOString().slice(0, 10);
export const businessDay = (date: Date) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
export const nextReset = (day: string) => new Date(dayDate(day).getTime() + 16 * 3600000).toISOString();
export const previousDay = (day: string) => dayText(new Date(dayDate(day).getTime() - 86400000));
export const invalidEngagement = () => new BadRequestException({ code: 'VALIDATION_ERROR', message: '积分请求格式不正确' });

export function recordTaskEnabled(day: string): boolean {
  const start = process.env['ENGAGEMENT_RECORD_TASK_START_DAY'];
  return !!start && /^\d{4}-\d{2}-\d{2}$/.test(start) &&
    Number.isFinite(dayDate(start).getTime()) && dayText(dayDate(start)) === start && day >= start;
}

export function checkInInput(raw: unknown): { businessDay: string; rulesVersion: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidEngagement();
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'businessDay,rulesVersion' || typeof value['businessDay'] !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value['businessDay']) || typeof value['rulesVersion'] !== 'string' ||
    value['rulesVersion'].length > 24) throw invalidEngagement();
  const parsed = dayDate(value['businessDay']);
  if (!Number.isFinite(parsed.getTime()) || dayText(parsed) !== value['businessDay']) throw invalidEngagement();
  return { businessDay: value['businessDay'], rulesVersion: value['rulesVersion'] };
}

// Facts are already durable before delivery: event order must never change rewards.
export function streakMilestones(days: string[]): string[] {
  const sorted = [...new Set(days)].sort();
  let length = 0, previous = '';
  return sorted.filter(day => {
    length = previousDay(day) === previous ? length + 1 : 1;
    previous = day;
    return length % 7 === 0;
  });
}

export function currentStreak(days: string[], today: string): number {
  const values = new Set(days);
  let cursor = values.has(today) ? today : previousDay(today), count = 0;
  while (values.has(cursor)) { count++; cursor = previousDay(cursor); }
  return count;
}
