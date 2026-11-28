import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useSession } from '../auth/context';
import { Sheet } from '../components/Sheet';
import { useHomeAppearance } from '../theme/homeAppearance';
import { lightHomeColors } from '../theme/homeColors';
import { colors, spacing } from '../theme/tokens';
import { listConversations, listOperations, type AiConversation, type AiOperation, type BillBasis } from './aiApi';
import { Answer } from './ChatParts';

export function ChatHistory({ onClose, onBasis, returnFocus }: {
  onClose: () => void;
  onBasis: (basis: BillBasis) => void;
  returnFocus: React.RefObject<ComponentRef<typeof Pressable> | null>;
}) {
  const { manager } = useSession();
  const light = useHomeAppearance().appearance === 'light';
  const textColor = light ? lightHomeColors.text : colors.text;
  const [conversations, setConversations] = useState<AiConversation[]>([]);
  const [operations, setOperations] = useState<AiOperation[]>([]);
  const [selected, setSelected] = useState<AiConversation>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requests = useRef({ version: 0, busy: false });

  const load = async (conversation?: AiConversation, before?: string) => {
    const request = requests.current;
    if (before && request.busy) return;
    let scope: ReturnType<typeof manager.scope>;
    try { scope = manager.scope(); } catch { return; }
    const current = ++request.version;
    request.busy = true;
    setLoading(true);
    setFailed(false);
    if (!before) {
      setSelected(conversation);
      setCursor(null);
      setConversations([]);
      setOperations([]);
    }
    try {
      if (conversation) {
        const page = await listOperations(scope, conversation.id, before);
        if (current !== request.version || !scope.current()) return;
        setOperations(previous => before ? [...previous, ...page.items] : page.items);
        setCursor(page.nextBefore);
      } else {
        const page = await listConversations(scope, before);
        if (current !== request.version || !scope.current()) return;
        setConversations(previous => before ? [...previous, ...page.items] : page.items);
        setCursor(page.nextBefore);
      }
    } catch {
      if (current === request.version && scope.current()) setFailed(true);
    } finally {
      if (current === request.version && scope.current()) {
        request.busy = false;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    const request = requests.current;
    load();
    return () => { request.version++; };
    // The sheet mounts anew for each open; user actions drive subsequent pages.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Sheet visible title={selected ? '历史对话' : '对话历史'} onClose={onClose}
      returnFocus={returnFocus} appearance="homeSettings">
      {selected ? <HistoryAction label="返回历史列表" color={textColor} onPress={() => load()} /> : null}
      {conversations.map(conversation => (
        <HistoryAction key={conversation.id}
          label={new Date(conversation.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}
          color={textColor} onPress={() => load(conversation)} />
      ))}
      {operations.map(operation => (
        <Answer key={operation.operationId} operation={operation} showQuestion onBasis={onBasis} />
      ))}
      {loading ? <Text accessibilityLiveRegion="polite" style={{ color: textColor }}>正在读取对话历史…</Text> : null}
      {!loading && !failed && (selected ? !operations.length : !conversations.length)
        ? <Text style={{ color: textColor }}>暂无已完成的问答。</Text> : null}
      {failed ? <HistoryAction label="历史暂时无法读取，点击重试" color={textColor}
        onPress={() => load(selected, cursor ?? undefined)} /> : null}
      {cursor && !loading && !failed ? <HistoryAction label="加载更多" color={textColor}
        onPress={() => load(selected, cursor)} /> : null}
    </Sheet>
  );
}

function HistoryAction({ label, color, onPress }: { label: string; color: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint="打开对应内容"
      onPress={onPress} style={styles.action}>
      <Text style={[styles.label, { color }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  action: { minHeight: 48, justifyContent: 'center', paddingVertical: spacing.sm },
  label: { fontWeight: '700' },
});
