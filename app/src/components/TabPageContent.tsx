import { type PropsWithChildren, useLayoutEffect, useState } from 'react';
import { type StyleProp, StyleSheet, View, type ViewStyle } from 'react-native';
import { XiaoheLoading } from './HomeParts';

export function useTabPageLoading(focused: boolean, pending: boolean, enabled = true) {
  const [revealed, setRevealed] = useState(false);

  useLayoutEffect(() => {
    if (!focused) {
      setRevealed(false);
      return;
    }
    if (!enabled || pending || revealed) return;

    // Keep content mounted so native layout and initial scroll can settle behind the loader.
    let revealFrame = 0;
    const layoutFrame = requestAnimationFrame(() => {
      revealFrame = requestAnimationFrame(() => setRevealed(true));
    });
    return () => {
      cancelAnimationFrame(layoutFrame);
      cancelAnimationFrame(revealFrame);
    };
  }, [enabled, focused, pending, revealed]);

  return enabled && focused && !revealed;
}

export function TabPageContent({ children, loading, message, color, style }: PropsWithChildren<{
  loading: boolean;
  message: string;
  color: string;
  style?: StyleProp<ViewStyle>;
}>) {
  return (
    <View style={styles.content}>
      <View style={[styles.content, style, loading && styles.hidden]}
        pointerEvents={loading ? 'none' : 'auto'} accessibilityElementsHidden={loading}
        importantForAccessibility={loading ? 'no-hide-descendants' : 'auto'}>
        {children}
      </View>
      {loading ? (
        <View style={StyleSheet.absoluteFill}>
          <XiaoheLoading message={message} color={color} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { flex: 1 },
  hidden: { opacity: 0 },
});
