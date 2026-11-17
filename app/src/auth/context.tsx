import {
  createContext,
  PropsWithChildren,
  useContext,
  useEffect,
  useSyncExternalStore,
} from 'react';
import { API_BASE_URL } from '../api/config';
import { SessionManager } from './session';
import { createSecureStore } from './storage';
import { clearPrivateImages } from './privateImages';
import { clearReportDocuments, sweepReportDocuments } from '../reports/reportDocuments';

const defaultManager = new SessionManager(
  API_BASE_URL,
  createSecureStore(API_BASE_URL),
  undefined,
  async () => {
    await clearPrivateImages();
    await sweepReportDocuments();
  },
  clearReportDocuments,
);
const SessionContext = createContext(defaultManager);
export function SessionProvider({
  children,
  manager = defaultManager,
}: PropsWithChildren<{ manager?: SessionManager }>) {
  useEffect(() => {
    manager.restore();
  }, [manager]);
  return (
    <SessionContext.Provider value={manager}>
      {children}
    </SessionContext.Provider>
  );
}
export function useSession() {
  const manager = useContext(SessionContext);
  const state = useSyncExternalStore(manager.subscribe, manager.snapshot);
  return { manager, state };
}
