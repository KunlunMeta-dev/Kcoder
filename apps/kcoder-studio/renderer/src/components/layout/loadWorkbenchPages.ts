export const loadSettingsPage = () =>
  import('@/components/settings/ConnectionsSettingsPage').then(module => ({
    default: module.ConnectionsSettingsPage,
  }))

export const loadGroupChatWorkspace = () =>
  import('@/features/group-chat/GroupChatWorkspace').then(module => ({
    default: module.GroupChatWorkspace,
  }))

export const loadPluginsPage = () =>
  import('@/pages/PluginsPage').then(module => ({ default: module.PluginsPage }))
