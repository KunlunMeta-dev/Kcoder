/** The retention verifier stays inside the Gateway and its trusted native children. */
export function createGatewayDeviceRuntime(auth, platform = process.platform) {
  let current, loading;
  const load = () => {
    loading ??= (async () => {
      const identity = await auth.getConnectionIdentity();
      const retentionVerifier = ['linux', 'darwin'].includes(platform)
        ? await auth.privateRetentionVerifier() : undefined;
      return current = { identity, retentionVerifier };
    })().catch(error => { loading = undefined; throw error; });
    return loading;
  };
  return {
    get current() { return current; },
    load,
    readSession(read, id) {
      if (current) return read(id);
      return read(id).then(async session => {
        if (!session || current) return session;
        await load();
        // Cold preparation is an asynchronous boundary. Read the current grant again.
        return read(id);
      });
    },
  };
}
