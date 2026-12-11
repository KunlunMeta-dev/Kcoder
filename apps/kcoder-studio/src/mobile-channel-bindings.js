/** Read-only presentation of bindings visible to the authenticated target owner. */
export function mobileChannelBindings(store, serversById, session, loginOwner, accountPrincipalFor) {
  const bindings = [];
  for (const connection of store.connections()) {
    for (const chat of store.chats(connection.id)) {
      const target = chat.binding?.target;
      const server = target && serversById.get(target.serverId);
      if (!server || !session.allowedServerIds.has(target.serverId) ||
          (server.security ? !loginOwner || target.loginOwner !== loginOwner : target.loginOwner !== undefined) ||
          (target.accountPrincipalId !== undefined && target.accountPrincipalId !== accountPrincipalFor?.(loginOwner, target.serverId)) ||
          typeof target.workspacePath !== 'string' || !target.workspacePath) continue;
      bindings.push({ serverId: target.serverId, workspacePath: target.workspacePath,
        threadId: target.threadId, platform: connection.platform, connectionLabel: connection.label });
    }
  }
  return { bindings };
}
