import { createContext, type PropsWithChildren, useContext, useEffect, useRef, useState } from 'react';
import * as Keychain from 'react-native-keychain';

export type HomeAppearance = 'dark' | 'light';

const defaultAppearance: HomeAppearance = 'light';
const service = 'campus-ledger:home-appearance';
const HomeAppearanceContext = createContext<{
  appearance: HomeAppearance;
  ready: boolean;
  selectAppearance: (appearance: HomeAppearance) => void;
  saveFailed: boolean;
}>({
  appearance: defaultAppearance,
  ready: true,
  selectAppearance: () => undefined,
  saveFailed: false,
});

export function HomeAppearanceProvider({
  children,
  loadPreference = true,
}: PropsWithChildren<{ loadPreference?: boolean }>) {
  const [appearance, setAppearance] = useState<HomeAppearance>(defaultAppearance);
  const [preferenceLoaded, setPreferenceLoaded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const selection = useRef(0);
  const writes = useRef(Promise.resolve());

  useEffect(() => {
    if (!loadPreference || selection.current !== 0) return;
    let active = true;
    Keychain.getGenericPassword({ service }).then(saved => {
      if (active && selection.current === 0 && saved &&
          (saved.password === 'light' || saved.password === 'dark')) {
        setAppearance(saved.password);
      }
    }).catch(() => undefined).finally(() => {
      if (active) setPreferenceLoaded(true);
    });
    return () => { active = false; };
  }, [loadPreference]);

  function selectAppearance(next: HomeAppearance) {
    const request = ++selection.current;
    setAppearance(next);
    setPreferenceLoaded(true);
    setSaveFailed(false);
    writes.current = writes.current.then(async () => {
      const saved = await Keychain.setGenericPassword('appearance', next, { service })
        .catch(() => false);
      if (selection.current === request) setSaveFailed(!saved);
    });
  }

  return (
    <HomeAppearanceContext.Provider value={{ appearance, ready: !loadPreference || preferenceLoaded, selectAppearance, saveFailed }}>
      {children}
    </HomeAppearanceContext.Provider>
  );
}

export function useHomeAppearance() {
  return useContext(HomeAppearanceContext);
}
