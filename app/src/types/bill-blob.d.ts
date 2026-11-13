declare module 'react-native/Libraries/Blob/BlobManager' {
  export default class BlobManager {
    static createFromOptions(data: {
      blobId: string;
      offset: number;
      size: number;
      type: string;
    }): Blob & { close(): void };
  }
}
