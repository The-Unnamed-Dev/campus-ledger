import * as Keychain from 'react-native-keychain';
import { classificationNotice, isClassificationId, validClassificationRange, type PendingClassification } from './classificationApi';

export function classificationStorage(baseUrl: string, userId: string) {
  const service = `campus-ledger:classification:${encodeURIComponent(baseUrl)}:${encodeURIComponent(userId)}`;

  async function read(): Promise<PendingClassification | undefined> {
    const value = await Keychain.getGenericPassword({ service });
    if (!value) return;
    const request = JSON.parse(value.password) as PendingClassification | null;
    if (value.username !== userId || !request || !isClassificationId(request.operationId) ||
      request.noticeVersion !== classificationNotice || !validClassificationRange(request)) {
      throw new Error('无法读取原分类请求');
    }
    return request;
  }

  return {
    read,
    async save(request: PendingClassification) {
      if (!await Keychain.setGenericPassword(userId, JSON.stringify(request), {
        service,
        storage: Keychain.STORAGE_TYPE.AES_GCM_NO_AUTH,
        securityLevel: Keychain.SECURITY_LEVEL.SECURE_SOFTWARE,
        accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      })) throw new Error('无法保存原分类请求');
    },
    async clear() {
      if (!await Keychain.resetGenericPassword({ service })) throw new Error('无法清理原分类请求');
    },
  };
}
