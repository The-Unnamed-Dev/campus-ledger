import { NativeModules } from 'react-native';

export async function clearPickerImages() {
  await NativeModules.PrivateImages.clearPicker();
}
export async function clearPrivateImages() {
  await NativeModules.PrivateImages.clearPrivate();
}
