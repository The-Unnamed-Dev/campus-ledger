import { Toast } from '../../components/HomeParts';
import { useHomeAppearance } from '../../theme/homeAppearance';
import { SettingsAppearanceProvider } from '../../theme/settingsAppearance';
import { AddEntrySheet } from './LedgerSheets';
import type { useAddEntry } from './useAddEntry';

export function AddEntryModal({ recorder, onPresenceChange, active = true }: {
  recorder: ReturnType<typeof useAddEntry>;
  onPresenceChange?: (present: boolean) => void;
  active?: boolean;
}) {
  const { appearance } = useHomeAppearance();
  return (
    <SettingsAppearanceProvider>
      <AddEntrySheet
        visible={active && recorder.open}
        onPresenceChange={onPresenceChange}
        categories={recorder.categories}
        categoryStatus={recorder.categoryStatus}
        onRetryCategories={recorder.reloadCategories}
        categoryActions={recorder.categoryActions}
        busy={recorder.busy}
        error={recorder.error}
        pending={recorder.pending}
        onClose={recorder.close}
        onSave={recorder.save}
        onRetry={recorder.retry}
        onAbandon={recorder.abandon}
        onInstallmentSaved={recorder.onInstallmentSaved}
      />
      <Toast text={recorder.savedNotice} colorScheme={appearance} />
    </SettingsAppearanceProvider>
  );
}
