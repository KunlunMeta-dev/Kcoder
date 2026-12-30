import { randomUUID } from 'expo-crypto';
import { setStringAsync } from 'expo-clipboard';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { t } from '@/i18n';
import { Button } from '@/components/ui';
import type { TaskRuntime } from '@/runtime/task-runtime';
import { AgentMessageController, agentMessageTargetKey, type AddressedMessageTarget } from '../../../../shared/agentMessageController';
import { resolveAgentMessageNavigation } from '@/runtime/task-runtime/agent-message-navigation';
import { mobileAgentMessageJournal } from '@/storage/agent-message-journal';
import { TaskMenuSheet } from './TaskMenu';
import { useTaskAppearance } from './taskStyles';
import { isAgentMessageReadDiagnostic } from '../../../../shared/agentMessageReadDiagnostic.mjs';

export function SessionMessagesPanel({ task, current, onClose }: { task: TaskRuntime; current(): boolean; onClose(): void }) {
  const { styles, colors } = useTaskAppearance();
  const router = useRouter();
  const active = useRef(true);
  const [navigationFailed, setNavigationFailed] = useState(false);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [diagnosticCopy, setDiagnosticCopy] = useState<'copied' | 'copy_failed'>();
  const controller = useMemo(() => new AgentMessageController({
    current: () => active.current && current() && !task.disposed,
    support: async () => task.agentMessageSupport(),
    request: (operation, input, scope) => task.agentMessageRequest(operation, input, scope),
    createId: randomUUID,
    journal: scope => {
      const profileId = task.reconnectContext?.profile.id;
      if (!profileId) throw new Error('agent_messages_profile_unavailable');
      return mobileAgentMessageJournal(profileId, scope, () => active.current && current() && task.agentMessageSupport().scope === scope);
    },
  // The task screen keys this panel by its original profile/target/workspace owner.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => { active.current = true; controller.activate(); void controller.load(); return () => { active.current = false; controller.dispose(); }; }, [controller]);
  const support = state.support;
  const complete = (state.page as { completeness?: string } | undefined)?.completeness === 'complete';
  const diagnosticAvailable = state.error === 'read_failed';
  const diagnostic = isAgentMessageReadDiagnostic(state.readDiagnostic) ? state.readDiagnostic : undefined;
  const diagnosticText = `session_messages_read\nstage: ${diagnostic?.stage ?? 'unknown'}\nreason: ${diagnostic?.reason ?? 'unknown'}`;
  const openTarget = async (target: AddressedMessageTarget) => {
    const context = task.reconnectContext;
    if (!context || !current() || task.agentMessageSupport().scope !== support?.scope) return;
    setNavigationFailed(false);
    try {
      const destination = await resolveAgentMessageNavigation(task, target.address ?? undefined, target.threadId);
      if (!active.current || !current() || task.agentMessageSupport().scope !== support?.scope) return;
      router.push({ pathname: '/h/[profileId]/task/[serverId]/[threadId]', params: destination });
      onClose();
    } catch { if (active.current && current()) setNavigationFailed(true); }
  };
  if (diagnosticOpen) return <TaskMenuSheet visible onClose={onClose} onBack={() => setDiagnosticOpen(false)}
    title={t('peer_messages.diagnostic.title')} testID="session-message-diagnostic-sheet">
    <View style={{ gap: 12 }}>
      <Text style={styles.taskMenuDetail}>{t('peer_messages.diagnostic.description')}</Text>
      <Text selectable testID="session-message-diagnostic-text" style={styles.taskMenuDetail}>{diagnosticAvailable ? diagnosticText : t('peer_messages.diagnostic.unavailable')}</Text>
      <Button testID="session-message-diagnostic-copy" disabled={!diagnosticAvailable} onPress={() => {
        void setStringAsync(diagnosticText).then(copied => { if (active.current && current()) setDiagnosticCopy(copied ? 'copied' : 'copy_failed'); }, () => { if (active.current && current()) setDiagnosticCopy('copy_failed'); });
      }}>{t(diagnosticCopy ? `peer_messages.diagnostic.${diagnosticCopy}` : 'peer_messages.diagnostic.copy')}</Button>
    </View>
  </TaskMenuSheet>;
  return <TaskMenuSheet visible onClose={onClose} title={t('peer_messages.title')} testID="session-messages-dialog">
    <View style={{ gap: 12, paddingBottom: 16 }}>
      <Text style={styles.taskMenuDetail}>{t('peer_messages.description')}</Text>
      {support?.messages && state.policy ? <View testID="session-message-policy" style={{ gap: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12 }}>
        <Text style={styles.taskMenuText}>{t('peer_messages.policy_title')}</Text>
        <Text style={styles.taskMenuDetail}>{t('peer_messages.policy_description')}</Text>
        <Button testID="session-message-policy-enable" disabled={state.busy || state.loading || state.error === 'policy_unknown'}
          onPress={() => void controller.savePolicy(!state.policy?.enabled, state.policy?.wakeIdle ?? false)}>{t(state.policy.enabled ? 'peer_messages.policy_disable' : 'peer_messages.policy_enable')}</Button>
        {state.policy.enabled ? <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: state.policy.wakeIdle }}
          disabled={state.busy || state.loading || state.error === 'policy_unknown'} onPress={() => void controller.savePolicy(true, !state.policy?.wakeIdle)}
          style={{ minHeight: 44, justifyContent: 'center' }}><Text style={styles.taskMenuText}>{state.policy.wakeIdle ? '☑ ' : '☐ '}{t('peer_messages.policy_wake')}</Text></Pressable> : null}
      </View> : null}
      <Button onPress={() => void controller.load()} disabled={state.loading || state.busy}>{t('peer_messages.refresh')}</Button>
      <View testID="session-message-diagnostic-slot" style={{ height: 44, opacity: diagnosticAvailable ? 1 : 0 }}
        pointerEvents={diagnosticAvailable ? 'auto' : 'none'} accessibilityElementsHidden={!diagnosticAvailable}
        importantForAccessibility={diagnosticAvailable ? 'auto' : 'no-hide-descendants'}>
        <Button variant="ghost" testID="session-message-diagnostic-open" disabled={!diagnosticAvailable} onPress={() => setDiagnosticOpen(true)}>{t('peer_messages.diagnostic.title')}</Button>
      </View>
      {state.loading ? <Text accessibilityRole="text" style={styles.taskMenuDetail}>{t('peer_messages.loading')}</Text> : null}
      {support && !support.discovery ? <Text style={styles.taskMenuDetail}>{t('peer_messages.unsupported')}</Text> : null}
      {state.page ? <Text style={styles.taskMenuDetail}>{t(state.page.coverage === 'resident_only' ? 'peer_messages.resident_only' : 'peer_messages.visible_scope')}</Text> : null}
      {state.page && !complete ? <Text style={styles.taskMenuDetail}>{t('peer_messages.partial')}</Text> : null}
      {complete && !state.targets.length ? <Text style={styles.taskMenuDetail}>{t('peer_messages.empty')}</Text> : null}
      {state.targets.map(target => <View key={agentMessageTargetKey(target)} style={{ borderColor: colors.border, borderWidth: 1, borderRadius: 12, padding: 12, gap: 4 }}>
        <Pressable testID="session-message-target" accessibilityRole="button" accessibilityState={{ selected: !!state.selected && agentMessageTargetKey(state.selected) === agentMessageTargetKey(target) }}
          onPress={() => controller.select(agentMessageTargetKey(target))} style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text style={styles.taskMenuText}>{target.title || target.threadId}</Text>
          <Text style={styles.taskMenuDetail}>{t(`peer_messages.activity.${target.status}`)}
            {target.presence !== 'resident' ? ` · ${t('peer_messages.not_resident')}` : ''}
            {target.lastTurn ? ` · ${t('peer_messages.last_turn')}: ${t(`peer_messages.turn.${target.lastTurn.status}`)}` : ''}</Text>
        </Pressable>
        <Button variant="ghost" onPress={() => void openTarget(target)}>{t('peer_messages.open_target')}</Button>
      </View>)}
      {state.page?.nextCursor ? <Button disabled={state.loading || state.busy} onPress={() => void controller.load(state.page?.nextCursor ?? undefined)}>{t('peer_messages.more')}</Button> : null}
      {support?.discovery && !support.messages ? <Text style={styles.taskMenuDetail}>{t('peer_messages.send_unsupported')}</Text> : null}
      {support?.messages && state.policy?.enabled ? <>
        <Text style={styles.taskMenuText}>{state.selected ? t('peer_messages.to', { title: state.selected.title || state.selected.threadId }) : t('peer_messages.choose_target')}</Text>
        <TextInput testID="session-message-input" accessibilityLabel={t('peer_messages.message')} multiline maxLength={16384}
          value={state.draft} onChangeText={value => controller.setDraft(value)}
          style={[styles.userText, { minHeight: 96, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 12, textAlignVertical: 'top' }]} />
        {support.finalResponse ? <Pressable testID="session-message-final" accessibilityRole="checkbox"
          accessibilityState={{ checked: !!state.requestFinal, disabled: state.busy || state.loading || !state.selected }}
          disabled={state.busy || state.loading || !state.selected}
          onPress={() => controller.setRequestFinal(!state.requestFinal)}
          style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text style={styles.taskMenuText}>{state.requestFinal ? '☑ ' : '☐ '}{t('peer_messages.request_final')}</Text>
        </Pressable> : null}
        {state.policy.wakeIdle && state.selected?.allowedModes.includes('wake_if_idle') ? <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: state.mode === 'wake_if_idle' }}
          onPress={() => { if (state.selected?.allowedModes.includes('enqueue_only')) controller.setMode(state.mode === 'wake_if_idle' ? 'enqueue_only' : 'wake_if_idle'); }}
          style={{ minHeight: 44, justifyContent: 'center' }}><Text style={styles.taskMenuText}>{state.mode === 'wake_if_idle' ? '☑ ' : '☐ '}{t('peer_messages.wake')}</Text></Pressable> : null}
        <Button testID="session-message-send" disabled={!controller.canSend()}
          onPress={() => void controller.send()}>{t(state.sending ? 'peer_messages.sending' : controller.retryCandidate() ? 'peer_messages.retry_original' : 'peer_messages.send')}</Button>
      </> : null}
      {state.error ? <Text accessibilityRole="alert" style={styles.taskMenuDanger}>{t(`peer_messages.error.${state.error}`)}</Text> : null}
      {navigationFailed ? <Text style={styles.taskMenuDetail}>{t('peer_messages.navigation_unavailable')}</Text> : null}
      {state.observations.length ? <><Text style={styles.taskMenuText}>{t('peer_messages.receipts')}</Text>
        <Text style={styles.taskMenuDetail}>{t('peer_messages.applied_meaning')}</Text>
        {[...state.observations].reverse().map(row => <View key={row.clientMessageId} style={{ gap: 4 }}>
          <Text style={styles.taskMenuDetail}>{row.targetThreadId} · {t(`peer_messages.receipt.${state.absent.includes(row.clientMessageId) ? 'not_accepted' : row.receipt?.status ?? 'unknown'}`)}</Text>
          {row.receipt?.response && !state.absent.includes(row.clientMessageId) && !['rejected', 'expired'].includes(row.receipt.status) ?
            <Text style={styles.taskMenuDetail}>{t(`peer_messages.response.${row.receipt.response.status}`)}</Text> : null}
          <Button variant="ghost" disabled={state.busy || !support?.messages} onPress={() => void controller.reconcile(row.clientMessageId)}>{t('peer_messages.lookup')}</Button>
        </View>)}
      </> : null}
    </View>
  </TaskMenuSheet>;
}
