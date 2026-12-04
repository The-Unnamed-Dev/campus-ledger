import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  createNavigatorFactory, TabRouter, useIsFocused, useNavigationBuilder,
  type DefaultNavigatorOptions, type NavigationProp, type ParamListBase,
  type StaticConfig, type TabNavigationState, type TabRouterOptions,
  type TypedNavigator,
} from '@react-navigation/native';

export type MainTabParamList = {
  Home: undefined;
  Ledger: undefined;
  AiChat: undefined;
  ImportBills: undefined;
};

const preloadOrder = ['Ledger', 'AiChat', 'ImportBills'] as const;
type ReadyTab = 'Home' | 'Ledger';
const ReadyContext = createContext<(tab: ReadyTab) => void>(() => {});

export function useMainTabReady(tab: ReadyTab, ready: boolean) {
  const markReady = useContext(ReadyContext);
  useEffect(() => {
    if (ready) markReady(tab);
  }, [tab, ready, markReady]);
}

type Options = Record<string, never>;
type Props = DefaultNavigatorOptions<ParamListBase, string | undefined,
  TabNavigationState<ParamListBase>, Options, Record<string, never>, NavigationProp<ParamListBase>> & TabRouterOptions;

function mainTabRouter(options: TabRouterOptions): ReturnType<typeof TabRouter> {
  const router = TabRouter(options);
  return { ...router, getStateForAction(state, action, config) {
    const next = router.getStateForAction(state, action, config);
    if (next?.stale !== false || action.type !== 'NAVIGATE') return next;
    const route = next.routes[next.index];
    // The Home shortcut returns to the start of navigation while the mounted tab instances stay available.
    return route.name === 'Home' ? { ...next, history: [{ type: 'route', key: route.key }] } : next;
  } };
}

function MainTabsView(props: Props) {
  const focused = useIsFocused();
  const { state, descriptors, NavigationContent } = useNavigationBuilder(mainTabRouter, props);
  const active = state.routes[state.index];
  const [retained, setRetained] = useState(() => new Set([active.name]));
  const [ready, setReady] = useState(() => new Set<ReadyTab>());
  const retain = useCallback((name: string) => {
    setRetained(previous => previous.has(name) ? previous : new Set([...previous, name]));
  }, []);
  const markReady = useCallback((name: ReadyTab) => {
    setReady(previous => previous.has(name) ? previous : new Set([...previous, name]));
  }, []);

  useLayoutEffect(() => retain(active.name), [active.name, retain]);
  useEffect(() => {
    if (!focused || !ready.has('Home')) return;
    const next = preloadOrder.find(name => !retained.has(name));
    if (!next || (next !== 'Ledger' && !ready.has('Ledger'))) return;
    if (typeof requestIdleCallback === 'function') {
      const task = requestIdleCallback(() => retain(next), { timeout: 250 });
      return () => cancelIdleCallback(task);
    }
    const frame = requestAnimationFrame(() => retain(next));
    return () => cancelAnimationFrame(frame);
  }, [focused, ready, retained, retain]);

  return <NavigationContent>
    <ReadyContext.Provider value={markReady}>
      <View style={styles.container}>
        {state.routes.map(route => {
          const visible = route.key === active.key;
          if (!visible && !retained.has(route.name)) return null;
          return <View key={route.key} style={[StyleSheet.absoluteFill, !visible && styles.hidden]}
            pointerEvents={visible ? 'auto' : 'none'} accessibilityElementsHidden={!visible}
            importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}>
            {descriptors[route.key].render()}
          </View>;
        })}
      </View>
    </ReadyContext.Provider>
  </NavigationContent>;
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  hidden: { opacity: 0 },
});

export function createMainTabNavigator<ParamList extends ParamListBase>() {
  type TypeBag = {
    ParamList: ParamList;
    NavigatorID: undefined;
    State: TabNavigationState<ParamList>;
    ScreenOptions: Options;
    EventMap: Record<string, never>;
    NavigationList: { [Name in keyof ParamList]: NavigationProp<ParamList, Name> };
    Navigator: typeof MainTabsView;
  };
  return createNavigatorFactory(MainTabsView)() as TypedNavigator<TypeBag, StaticConfig<TypeBag>>;
}
