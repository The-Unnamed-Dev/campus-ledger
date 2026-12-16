export interface ManagedUser {
  id: string;
  account: string;
  role: string;
  enabled: boolean;
  online: boolean;
  securityVersion: number;
  createdAt: string;
  profile: { nickname: string | null; school: string | null; grade: string | null; version: number } | null;
}

export interface UsersPage {
  items: ManagedUser[];
  nextBefore: string | null;
}

export interface AuditEntry {
  id: string;
  actorId: string;
  actorAccount: string | null;
  actorNickname: string | null;
  operation: string;
  changedFields: string | null;
  enabled: boolean | null;
  announcementId: string | null;
  createdAt: string;
}

export interface AuditPage {
  items: AuditEntry[];
  nextBefore: string | null;
}

export type UserChange =
  | { kind: 'status'; id: string; body: { version: number; enabled: boolean } }
  | { kind: 'profile'; id: string; body: { version: number; nickname?: string; school?: string | null; grade?: string | null } };

export interface PendingUserChange {
  change: UserChange;
  key: string;
  inFlight: boolean;
}
