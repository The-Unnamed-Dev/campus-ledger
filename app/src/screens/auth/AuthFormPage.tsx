import type { PropsWithChildren } from 'react';
import { Link, Page, Panel } from '../../components/AccountUI';
import { useSettingsAppearance } from '../../theme/settingsAppearance';

export function AuthFormPage({ title, onBack, children }: PropsWithChildren<{
  title: string;
  onBack?: () => void;
}>) {
  const light = useSettingsAppearance().appearance === 'light';
  return (
    <Page title={title} solid={light} topInset>
      <Panel solid={light}>{children}</Panel>
      {onBack ? <Link title="返回登录" onPress={onBack} /> : null}
    </Page>
  );
}
