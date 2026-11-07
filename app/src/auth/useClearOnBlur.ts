import { useCallback, useRef } from 'react';
import { useFocusEffect } from '@react-navigation/native';

export function useClearOnBlur(clear: () => void) {
  const latest = useRef(clear);
  latest.current = clear;
  useFocusEffect(useCallback(() => () => latest.current(), []));
}
