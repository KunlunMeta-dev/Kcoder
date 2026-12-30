export const loadSettingsPage = () =>
  import('@/components/settings/ConnectionsSettingsPage').then(module => ({
    default: module.ConnectionsSettingsPage,
  }))

export const loadGroupChatWorkspace = () =>
  import('@/features/group-chat/GroupChatWorkspace').then(module => ({
    default: module.GroupChatWorkspace,
  }))

export const loadPluginsWorkspace = () =>
  import('@/components/plugins/PluginsWorkspace').then(module => ({ default: module.PluginsWorkspace }))

export const loadPluginsPage = () => {
  // Start both code downloads on hover or navigation. The mounted workspace
  // still owns target selection, authorization and inventory reads.
  void loadPluginsWorkspace().catch(() => undefined)
  return import('@/pages/PluginsPage').then(module => ({ default: module.PluginsPage }))
}
