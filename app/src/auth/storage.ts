import * as Keychain from 'react-native-keychain';
import { emptyVault, parseVault, SecureStore } from './vault';
export { emptyVault, parseVault } from './vault';
export type { Credential, Receipt, Vault, SecureStore } from './vault';
export function createSecureStore(environment: string): SecureStore {
  const service = `campus-ledger:${encodeURIComponent(environment)}`;
  return {
    async reset() {
      const result = await Keychain.resetGenericPassword({ service });
      if (!result) {
        throw new Error('无法清理不可用的本机凭据，请重试');
      }
    },
    async read() {
      const value = await Keychain.getGenericPassword({ service });
      return value ? parseVault(value.password) : emptyVault();
    },
    async write(value) {
      const result = await Keychain.setGenericPassword(
        'session',
        JSON.stringify(value),
        {
          service,
          storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
          securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
          accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
        },
      );
      if (!result) {
        throw new Error('安全保存失败，请重试');
      }
    },
  };
}
