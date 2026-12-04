import { requireNativeComponent, type NativeSyntheticEvent, type ViewProps } from 'react-native';

type Props = ViewProps & {
  onImeInsetsChange: (event: NativeSyntheticEvent<{ visible: boolean; bottom: number }>) => void;
};

export const AndroidImeInsets = requireNativeComponent<Props>('CampusImeInsets');
