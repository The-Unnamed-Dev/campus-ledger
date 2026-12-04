import { useCallback } from 'react';
import type { LayoutChangeEvent, ScrollView } from 'react-native';
import {
  cancelAnimation, scrollTo, useAnimatedReaction, useAnimatedRef, useAnimatedScrollHandler,
  useSharedValue, withSpring,
} from 'react-native-reanimated';
import { useMotionReduced } from '../motion/MotionProvider';

const BOTTOM_TOLERANCE = 8;
// Critically damped. A growing reply can retarget without dropping the current scroll velocity.
const followSpring = { mass: 1, stiffness: 2500, damping: 100, overshootClamping: true };

export function useChatScroll(active: boolean, openingTab = false) {
  const immediate = useMotionReduced() || openingTab;
  const scroll = useAnimatedRef<ScrollView>();
  const following = useSharedValue(true);
  const viewport = useSharedValue(0);
  const content = useSharedValue(0);
  const offset = useSharedValue(0);
  const position = useSharedValue(0);

  const onScroll = useAnimatedScrollHandler({
    onScroll: event => { offset.set(event.contentOffset.y); },
    onBeginDrag: () => {
      following.set(false);
      cancelAnimation(position);
    },
    onEndDrag: event => {
      following.set(event.contentSize.height - event.layoutMeasurement.height - event.contentOffset.y <= BOTTOM_TOLERANCE);
    },
    onMomentumEnd: event => {
      if (event.contentSize.height - event.layoutMeasurement.height - event.contentOffset.y <= BOTTOM_TOLERANCE) {
        following.set(true);
      }
    },
  });

  useAnimatedReaction(
    () => active && following.get() && viewport.get() > 0
      ? { bottom: Math.ceil(Math.max(0, content.get() - viewport.get())), immediate }
      : null,
    (next, previous) => {
      if (!next) {
        cancelAnimation(position);
        return;
      }
      if (next.bottom === previous?.bottom && next.immediate === previous.immediate) return;
      if (!previous) position.set(Math.max(0, offset.get()));
      position.set(next.immediate ? next.bottom : withSpring(next.bottom, followSpring));
    },
  );

  useAnimatedReaction(
    () => position.get(),
    y => {
      if (active && following.get()) scrollTo(scroll, 0, y, false);
    },
  );

  const onLayout = useCallback((event: LayoutChangeEvent) => viewport.set(event.nativeEvent.layout.height), [viewport]);
  const onContentSizeChange = useCallback((_width: number, height: number) => content.set(height), [content]);
  const follow = useCallback(() => following.set(true), [following]);

  return { scroll, onScroll, onLayout, onContentSizeChange, follow };
}
