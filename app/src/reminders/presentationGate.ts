import { createContext, useContext, useEffect } from 'react';

export type ReminderGate = 'home' | 'overlay';
type GateRegistration = (gate: ReminderGate) => () => void;
export const ReminderGateContext = createContext<GateRegistration | null>(null);

export function useReminderGate(gate: ReminderGate, active: boolean) {
  const register = useContext(ReminderGateContext);
  useEffect(() => {
    if (active) return register?.(gate);
  }, [active, gate, register]);
}
