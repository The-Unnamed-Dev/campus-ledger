import { useEffect, useState } from 'react';
import * as Keychain from 'react-native-keychain';
import type { Building } from './campus';
import type { CampusEffect } from './useCampus';

type Step = { kind: 'welcome' | 'record' | 'done' } | { kind: 'waiting'; entryId?: string };
type Progress = {
  owner: string;
  step: Step;
  mergeSeen: boolean;
  citizenSeen: boolean;
  upgrade?: Building;
};

type Flag = 'intro' | 'merge' | 'citizen';
const service = (owner: string, flag: Flag) => `campus-ledger.campus-guide.${flag}.${owner}`;

function remember(owner: string, flag: Flag) {
  return Keychain.setGenericPassword('guide', 'done', { service: service(owner, flag) });
}

export function useCampusGuide(owner: string | undefined, effect: CampusEffect | null) {
  const [progress, setProgress] = useState<Progress>();
  const current = progress?.owner === owner ? progress : undefined;

  useEffect(() => {
    if (!owner) return;
    let active = true;
    Promise.all([
      Keychain.getGenericPassword({ service: service(owner, 'intro') }),
      Keychain.getGenericPassword({ service: service(owner, 'merge') }),
      Keychain.getGenericPassword({ service: service(owner, 'citizen') }).catch(() => false as const),
    ]).then(([intro, merge, citizen]) => {
      if (active) setProgress({ owner, step: { kind: intro ? 'done' : 'welcome' }, mergeSeen: !!merge, citizenSeen: !!citizen });
    }).catch(() => {
      // 无法读取时保留校园的普通交互，避免给已有进度的用户重复弹出引导。
    });
    return () => { active = false; };
  }, [owner]);

  useEffect(() => {
    if (effect?.kind !== 'merge' || !owner) return;
    setProgress(previous => previous?.owner === owner && !previous.mergeSeen && !previous.upgrade
      ? { ...previous, upgrade: effect.kept } : previous);
  }, [effect, owner, current?.owner]);

  function advance(step: Step) {
    setProgress(previous => previous && previous.owner === owner ? { ...previous, step } : previous);
  }

  return {
    step: current?.step,
    upgrade: current?.upgrade,
    canShowFirstResident: !!current && !current.citizenSeen,
    start: () => advance({ kind: 'record' }),
    recorded: (entryId?: string) => {
      if (current?.step.kind === 'record') advance({ kind: 'waiting', entryId });
    },
    finish: () => {
      if (!current) return;
      advance({ kind: 'done' });
      remember(current.owner, 'intro').catch(() => undefined);
    },
    dismissUpgrade: () => {
      if (!current) return;
      setProgress(previous => previous && previous.owner === owner
        ? { ...previous, mergeSeen: true, upgrade: undefined } : previous);
      remember(current.owner, 'merge').catch(() => undefined);
    },
    dismissFirstResident: () => {
      if (!current) return;
      setProgress(previous => previous && previous.owner === owner ? { ...previous, citizenSeen: true } : previous);
      remember(current.owner, 'citizen').catch(() => undefined);
    },
  };
}
