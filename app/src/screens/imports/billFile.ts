import { NativeModules } from 'react-native';
// React Native has no public constructor for an existing native Blob handle.
// eslint-disable-next-line @react-native/no-deep-imports
import BlobManager from 'react-native/Libraries/Blob/BlobManager';

export const XLSX_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type BlobData = { blobId: string; offset: number; size: number; type: string };
export type BillFile = { name: string; body: Blob & { close(): void } };

export async function pickBill(): Promise<BillFile | null> {
  const picker = NativeModules.BillDocuments as {
    pick(): Promise<{ name: string; data: BlobData } | null>;
  };
  const result = await picker.pick();
  // The Android module stores the bounded document in RN's in-memory Blob storage.
  return result
    ? { name: result.name, body: BlobManager.createFromOptions(result.data) }
    : null;
}
