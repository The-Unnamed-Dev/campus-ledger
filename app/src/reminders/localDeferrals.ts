import * as Keychain from 'react-native-keychain';
import { reminderGroupTitles, type ReminderGroup } from './reminderApi';

const groups = Object.keys(reminderGroupTitles) as ReminderGroup[];
const service = (userId: string, group: ReminderGroup) => `campus-ledger.reminder-deferral.${userId}.${group}`;

export async function readLocalDeferrals(userId: string) {
  return Promise.all(groups.map(async (group) => {
    try {
      const value = await Keychain.getGenericPassword({ service: service(userId, group) });
      return [group, value ? value.password : undefined] as const;
    } catch {
      return [group, undefined] as const;
    }
  }));
}

export async function recordLocalDeferral(userId: string, group: ReminderGroup, day: string) {
  await Keychain.setGenericPassword('business-day', day, {
    service: service(userId, group),
    storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
    securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
    accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}
