export function createServerConnectionProbe({ keyFor, brokersFor, createBroker, admit, timeoutMs,
  scheduleIdle, removeBroker, terminateChild }) {
  return async function testServerConnection(
    target,
    { fresh = false, loginOwner, authentication, reservation } = {},
  ) {
    const key = keyFor(target);
    admit(target, key, reservation);
    const sameContext = (candidate) =>
      target.security ? candidate.loginOwner === loginOwner : true;
    const existingBroker =
      (fresh ? undefined : [...(brokersFor(key) ?? [])].find(
        (candidate) => !candidate.closed && !candidate.nativeManagementOnly && !candidate.dedicatedGroup && sameContext(candidate),
      ));
    const broker = existingBroker ?? await createBroker(target, undefined, key, { authentication, loginOwner, reservation });
    if (broker.child.oidcAuthorizationPending) throw new Error("Complete the original organization SSO request first");
    if (broker.idleTimer) {
      clearTimeout(broker.idleTimer);
      broker.idleTimer = null;
    }
    let resolveHealth;
    let rejectHealth;
    let healthTimeout;
    const initialized = new Promise((resolveInitialize, rejectInitialize) => {
      rejectHealth = rejectInitialize;
      healthTimeout = setTimeout(
        () =>
          rejectInitialize(
            new Error(
              `app-server initialize timed out after ${timeoutMs}ms`,
            ),
          ),
        timeoutMs,
      );
      resolveHealth = (message) => {
        clearTimeout(healthTimeout);
        if (message.error)
          rejectInitialize(
            new Error(message.error.message || "app-server initialize failed"),
          );
        else resolveInitialize(message.result);
      };
    });
    const healthClient = {
      channel: "runtime",
      send(message) {
        if (message.id === 1) resolveHealth(message);
        else if (
          ["server/transportError", "server/disconnected"].includes(
            message.method,
          )
        ) {
          const failure = new Error(
            message.params?.message ||
              "app-server exited before initialize completed",
          );
          if (message.params?.authenticationRejected === true) {
            failure.authenticationRejected = true;
          }
          rejectHealth(failure);
        }
        return true;
      },
      pause() {},
      resume() {},
      close() {
        rejectHealth(new Error("app-server exited before initialize completed"));
      },
    };
    let attached = false;
    let healthy = false;
    try {
      admit(target, key, reservation);
      broker.attach(healthClient);
      attached = true;
      broker.receive(
        healthClient,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2026-07-27",
            clientInfo: {
              name: "kcoder-studio-connection-test",
              version: "0.1.0",
            },
          },
        }),
      );
      const result = await initialized;
      healthy = true;
      return {
        ok: true,
        runtime: target.runtime,
        serverInfo: result?.serverInfo,
        protocolVersion: result?.protocolVersion,
        capabilities: result?.capabilities,
        ...(reservation ? { broker } : {}),
      };
    } finally {
      clearTimeout(healthTimeout);
      if (attached) broker.detach(healthClient);
      if (healthy || reservation) {
        scheduleIdle(key, broker);
      } else if (!existingBroker && broker.clientCount === 0 && !broker.ownsChannelHost) {
        // A failed probe cannot dispose a peer's runtime or an owned channel host.
        removeBroker(key, broker);
        await terminateChild(broker.child, { eofMs: 0 });
      }
    }
  };
}
