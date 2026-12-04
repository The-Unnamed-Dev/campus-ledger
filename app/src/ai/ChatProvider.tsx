import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type PropsWithChildren } from 'react';
import { AppState } from 'react-native';
import { useSession } from '../auth/context';
import { ChatSession } from './chatSession';

const ChatContext = createContext<ChatSession | null>(null);

export function ChatProvider({ children }: PropsWithChildren) {
  const { manager, state } = useSession();
  let signal: AbortSignal | undefined;
  if (state.status === 'authenticated') {
    try { signal = manager.scope().signal; } catch { /* The session gate is active. */ }
  }
  const chat = useMemo(() => new ChatSession(() => {
    const scope = manager.scope();
    if (scope.signal !== signal) throw new Error('The sign-in session has changed');
    return scope;
  }), [manager, signal]);
  useEffect(() => {
    if (AppState.currentState === 'background') chat.background();
    else chat.foreground();
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'background') chat.background();
      if (next === 'active') chat.foreground();
    });
    return () => {
      subscription.remove();
      chat.dispose();
    };
  }, [chat]);
  return <ChatContext.Provider value={chat}>{children}</ChatContext.Provider>;
}

export function useChat(active = true) {
  const chat = useContext(ChatContext);
  if (!chat) throw new Error('ChatProvider is required');
  const state = useSyncExternalStore(chat.subscribe, chat.snapshot);
  useEffect(() => {
    if (active) chat.enter();
  }, [active, chat]);
  return { chat, state };
}
