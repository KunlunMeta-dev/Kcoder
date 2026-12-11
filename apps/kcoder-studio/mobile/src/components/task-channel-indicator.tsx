import { useCallback, useSyncExternalStore } from 'react';
import { View } from 'react-native';
import { Network } from 'lucide-react-native';
import { ChannelPlatformIcon } from './channel-platform-icon';
import type { GatewayProfile } from '@/gateway/types';
import { channelBindingScope } from '@/gateway/channel-binding-events';
import { ChannelBindingSource, emptyChannelBindings, taskChannelKey } from '@/runtime/channel-bindings';
import { channelPlatformIcons } from '@/assets/channel-platform-icons';
import { useTheme } from '@/theme';
import { t } from '@/i18n';

const sources = new Map<string, ChannelBindingSource>();

export function TaskChannelIndicator({ profile, serverId, workspacePath, threadId, enabled = true }: {
  profile?: GatewayProfile | null;
  serverId: string;
  workspacePath?: string;
  threadId: string;
  enabled?: boolean;
}) {
  const { colors } = useTheme();
  const scope = enabled && profile && workspacePath ? channelBindingScope(profile) : '';
  const subscribe = useCallback((listener: () => void) => {
    if (!scope || !profile) return () => {};
    let source = sources.get(scope);
    if (!source) { source = new ChannelBindingSource(profile); sources.set(scope, source); }
    source.profile = profile;
    const stop = source.subscribe(listener);
    return () => {
      stop();
      if (!source.observed && sources.get(scope) === source) sources.delete(scope);
    };
  }, [scope, profile]);
  const snapshot = useCallback(() => sources.get(scope)?.snapshot() ?? emptyChannelBindings, [scope]);
  const bindings = useSyncExternalStore(subscribe, snapshot, () => emptyChannelBindings);
  const binding = workspacePath ? bindings.get(taskChannelKey(serverId, workspacePath, threadId)) : undefined;
  if (!binding) return null;
  const xml = Object.hasOwn(channelPlatformIcons, binding.platform) ? channelPlatformIcons[binding.platform] : undefined;
  return <View testID={`task-channel-${serverId}-${threadId}`} accessible accessibilityRole="image"
    accessibilityLabel={t('channels.bound_indicator', { name: binding.connectionLabel })}
    style={{ width: 16, height: 16, flexShrink: 0 }}>
    {xml ? <ChannelPlatformIcon xml={xml} />
      : <Network size={16} color={colors.textMuted} accessible={false} />}
  </View>;
}
