import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as Keychain from 'react-native-keychain';
import { API_BASE_URL } from '../api/config';
import { useSession } from '../auth/context';
import {
  announcementCutoff, type AnnouncementMarker, listAnnouncementMarkers, recentAnnouncements,
} from './announcementApi';

const pollInterval = 30_000;
type ReadState = { service: string; items: Map<string, number>; canPersist: boolean };

function recentReadItems(value: string | undefined, cutoff: number) {
  const items = new Map<string, number>();
  if (!value) return items;
  const entries: unknown = JSON.parse(value);
  if (!Array.isArray(entries)) return items;
  for (const entry of entries) {
    if (Array.isArray(entry) && typeof entry[0] === 'string' &&
      typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= cutoff) {
      items.set(entry[0], entry[1]);
    }
  }
  return items;
}

export function useAnnouncementBadge(enabled: boolean) {
  const { manager, state: session } = useSession();
  const userId = session.status === 'authenticated' ? session.userId : undefined;
  const service = userId
    ? `campus-ledger:announcements-read:${encodeURIComponent(API_BASE_URL)}:${userId}`
    : undefined;
  const [unreadFor, setUnreadFor] = useState<string>();
  const [readState, setReadState] = useState<ReadState>();
  const latestRead = useRef<ReadState | undefined>(undefined);
  const read = readState?.service === service ? readState?.items : undefined;
  const writes = useRef(Promise.resolve());

  useEffect(() => {
    if (!service) return;
    let mounted = true;
    writes.current.then(async () => {
      let items = new Map<string, number>();
      let canPersist = true;
      try {
        const stored = await Keychain.getGenericPassword({ service });
        items = recentReadItems(stored ? stored.password : undefined, announcementCutoff(Date.now()));
      } catch {
        // Keep the stored history intact if the local read failed.
        canPersist = false;
      }
      if (mounted) {
        const state = { service, items, canPersist };
        latestRead.current = state;
        setReadState(state);
      }
    });
    return () => { mounted = false; };
  }, [service]);

  useEffect(() => {
    if (!enabled || !service || !read) return;
    const readItems = read;
    let mounted = true;
    let active = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    async function check() {
      if (request) return;
      const controller = new AbortController();
      request = controller;
      let sessionSignal: AbortSignal | undefined;
      const abort = () => controller.abort();
      try {
        const scope = manager.scope();
        sessionSignal = scope.signal;
        sessionSignal.addEventListener('abort', abort);
        const cutoff = announcementCutoff(Date.now());
        let before: string | null = null;
        do {
          const raw = await listAnnouncementMarkers(scope.client, before, controller.signal);
          if (!mounted || !active || controller.signal.aborted || !scope.current()) return;
          const page = recentAnnouncements(raw, cutoff);
          if (page.items.some(item => !readItems.has(item.id))) {
            setUnreadFor(service);
            return;
          }
          before = page.nextBefore;
        } while (before);
        setUnreadFor(undefined);
      } catch {
        // Availability of an optional badge must not block the home screen.
      } finally {
        sessionSignal?.removeEventListener('abort', abort);
        if (request === controller) request = undefined;
      }
    }
    function start() {
      check();
      timer = setInterval(check, pollInterval);
    }
    function stop() {
      clearInterval(timer);
      timer = undefined;
      request?.abort();
      request = undefined;
    }

    if (active) start();
    const subscription = AppState.addEventListener('change', next => {
      const wasActive = active;
      active = next === 'active';
      if (active && !wasActive) start();
      if (!active) stop();
    });
    return () => {
      mounted = false;
      subscription.remove();
      stop();
    };
  }, [enabled, manager, read, service]);

  const markRead = useCallback((item: AnnouncementMarker) => {
    const current = latestRead.current;
    if (!service || current?.service !== service || current.items.has(item.id)) return;
    const cutoff = announcementCutoff(Date.now());
    const state = { ...current, items: new Map([...current.items].filter(([, publishedAt]) => publishedAt >= cutoff)) };
    state.items.set(item.id, Date.parse(item.publishedAt));
    latestRead.current = state;
    setReadState(state);
    if (!state.canPersist) return;
    writes.current = writes.current.then(async () => {
      await Keychain.setGenericPassword('read', JSON.stringify([...state.items]), { service });
    }).catch(() => undefined);
  }, [service]);

  return { unread: !!service && unreadFor === service, read, markRead };
}
