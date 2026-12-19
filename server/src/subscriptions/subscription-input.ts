import { BadRequestException } from '@nestjs/common';
import type { SubscriptionCycle } from '../generated/prisma/enums.js';
import { parseBusinessDate } from '../ledger/business-date.js';

export const SUBSCRIPTION_CYCLES = ['monthly', 'quarterly', 'yearly'] as const;
export const MAX_SUBSCRIPTION_NAME = 60;
export const MAX_SUBSCRIPTION_NOTE = 120;
export const MAX_SUBSCRIPTION_LEAD_DAYS = 30;
export const MAX_SUBSCRIPTION_VERSION = 2147483647;
export const MAX_SUBSCRIPTION_AMOUNT_MINOR = 999_999_999_999n;

export const invalidSubscription = () => new BadRequestException({
  code: 'VALIDATION_ERROR',
  message: '订阅请求参数无效',
});

const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,9})(?:\.([0-9]{1,2}))?$/;
const ID_PATTERN = /^[a-f0-9]{32}$/;

export interface SubscriptionDraft {
  id: string;
  name: string;
  amountMinor: bigint;
  cycle: SubscriptionCycle;
  nextRenewalOn: string;
  leadDays: number | null;
  note: string | null;
}

export interface SubscriptionPatch {
  expectedVersion: number;
  name?: string;
  amountMinor?: bigint;
  cycle?: SubscriptionCycle;
  nextRenewalOn?: string;
  leadDays?: number | null;
  note?: string | null;
  enabled?: boolean;
}

function readName(value: unknown): string {
  if (typeof value !== 'string') throw invalidSubscription();
  const name = value.trim();
  if (!name || name.length > MAX_SUBSCRIPTION_NAME) throw invalidSubscription();
  return name;
}

function readAmount(value: unknown): bigint {
  if (typeof value !== 'string') throw invalidSubscription();
  const match = AMOUNT_PATTERN.exec(value);
  if (!match || match[1] === undefined) throw invalidSubscription();
  const minor = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  if (minor < 1n || minor > MAX_SUBSCRIPTION_AMOUNT_MINOR) throw invalidSubscription();
  return minor;
}

function readCycle(value: unknown): SubscriptionCycle {
  const cycle = SUBSCRIPTION_CYCLES.find((candidate) => candidate === value);
  if (!cycle) throw invalidSubscription();
  return cycle;
}

function readRenewalDate(value: unknown): string {
  try {
    return parseBusinessDate(value);
  } catch {
    throw invalidSubscription();
  }
}

function readLeadDays(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_SUBSCRIPTION_LEAD_DAYS) {
    throw invalidSubscription();
  }
  return value;
}

function readNote(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw invalidSubscription();
  const note = value.trim();
  if (note.length > MAX_SUBSCRIPTION_NOTE) throw invalidSubscription();
  return note === '' ? null : note;
}

function readObject(body: unknown, required: readonly string[], optional: readonly string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidSubscription();
  const allowed = new Set([...required, ...optional]);
  if (Object.keys(body).some((key) => !allowed.has(key)) || required.some((key) => !Object.hasOwn(body, key))) {
    throw invalidSubscription();
  }
  return body as Record<string, unknown>;
}

export function readSubscriptionDraft(body: unknown): SubscriptionDraft {
  const values = readObject(body, ['id', 'name', 'amount', 'cycle', 'nextRenewalOn'], ['leadDays', 'note']);
  const { id } = values;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw invalidSubscription();
  return {
    id,
    name: readName(values['name']),
    amountMinor: readAmount(values['amount']),
    cycle: readCycle(values['cycle']),
    nextRenewalOn: readRenewalDate(values['nextRenewalOn']),
    leadDays: values['leadDays'] === undefined ? null : readLeadDays(values['leadDays']),
    note: values['note'] === undefined ? null : readNote(values['note']),
  };
}

const PATCHABLE = ['name', 'amount', 'cycle', 'nextRenewalOn', 'leadDays', 'note', 'enabled'] as const;

export function readSubscriptionPatch(body: unknown): SubscriptionPatch {
  const values = readObject(body, ['version'], PATCHABLE);
  const version = values['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > MAX_SUBSCRIPTION_VERSION) {
    throw invalidSubscription();
  }
  if (!PATCHABLE.some((key) => Object.hasOwn(values, key))) throw invalidSubscription();
  const patch: SubscriptionPatch = { expectedVersion: version };
  if (Object.hasOwn(values, 'name')) patch.name = readName(values['name']);
  if (Object.hasOwn(values, 'amount')) patch.amountMinor = readAmount(values['amount']);
  if (Object.hasOwn(values, 'cycle')) patch.cycle = readCycle(values['cycle']);
  if (Object.hasOwn(values, 'nextRenewalOn')) patch.nextRenewalOn = readRenewalDate(values['nextRenewalOn']);
  if (Object.hasOwn(values, 'leadDays')) patch.leadDays = readLeadDays(values['leadDays']);
  if (Object.hasOwn(values, 'note')) patch.note = readNote(values['note']);
  if (Object.hasOwn(values, 'enabled')) {
    if (typeof values['enabled'] !== 'boolean') throw invalidSubscription();
    patch.enabled = values['enabled'];
  }
  return patch;
}

export function readSubscriptionVersion(value: unknown): number {
  const text = Array.isArray(value) ? value[0] : value;
  if (typeof text !== 'string' || !/^[0-9]{1,10}$/.test(text)) throw invalidSubscription();
  return positiveVersion(Number(text));
}

export function readSubscriptionDeletion(body: unknown): number {
  return positiveVersion(readObject(body, ['version'], [])['version']);
}

function positiveVersion(version: unknown): number {
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > MAX_SUBSCRIPTION_VERSION) {
    throw invalidSubscription();
  }
  return version;
}
