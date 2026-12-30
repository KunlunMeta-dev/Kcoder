import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { t } from '@/i18n';
import { peerAgentMetadata } from '../../../../shared/peerAgentMessage';
import type { ChatMessage, TaskRuntime } from '@/runtime/task-runtime';
import { useTaskAppearance } from './taskStyles';
import { resolveAgentMessageNavigation } from '@/runtime/task-runtime/agent-message-navigation';

export function PeerAgentBubble({ message, task, readOnly }: { message: ChatMessage; task?: TaskRuntime; readOnly: boolean }) {
  const { styles } = useTaskAppearance();
  const router = useRouter();
  const active = useRef(true);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const owner = JSON.stringify([task?.agentMessageSupport().scope, task?.getSnapshot().threadId, message.id]);
  const latest = useRef(owner); latest.current = owner;
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const metadata = peerAgentMetadata(message, task?.getSnapshot().threadId);
  const context = task?.reconnectContext;
  const enabled = !readOnly && Boolean(metadata && task && context && task.agentMessageSupport().discovery);
  const openSource = async () => {
    if (!enabled || opening || !task || !metadata || !context) return;
    const original = latest.current;
    const scope = task.agentMessageSupport().scope;
    setOpening(true); setFailed(false);
    try {
      const target = await resolveAgentMessageNavigation(task, metadata.sourceAddress, metadata.sourceThreadId);
      if (active.current && latest.current === original && task.agentMessageSupport().scope === scope) router.push({ pathname: '/h/[profileId]/task/[serverId]/[threadId]', params: target });
    } catch { if (active.current && latest.current === original) setFailed(true); }
    finally { if (active.current && latest.current === original) setOpening(false); }
  };
  return <View testID="peer-agent-message" style={styles.messageRow}><View style={[styles.messageBubble, styles.assistantBubble]}>
    <Text style={styles.taskMenuDetail}>{t('peer_messages.from_agent')}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel={t('peer_messages.open_source', { id: metadata?.sourceThreadId ?? '' })}
      disabled={!enabled || opening} accessibilityState={{ disabled: !enabled || opening }} style={{ minHeight: 44, justifyContent: 'center' }}
      onPress={() => void openSource()}>
      <Text style={styles.taskMenuText}>{metadata?.sourceThreadId ?? t('peer_messages.source_unknown')}</Text>
    </Pressable>
    {failed ? <Text accessibilityRole="text" style={styles.taskMenuDetail}>{t('peer_messages.navigation_unavailable')}</Text> : null}
    <Text selectable style={styles.userText}>{message.content}</Text>
  </View></View>;
}
