/** Retrying a timed-out read never replays a create, start, message or model call. */
export async function readRoomPage(rpc, params, recordTimeout) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await rpc.request('group/read', params, 45_000); }
    catch (error) {
      if (!/^RPC group\/read timed out after 45000ms$/.test(error.message)) throw error;
      await recordTimeout({ attempt, at: new Date().toISOString(), afterSequence: params.afterSequence, timeoutMs: 45_000 });
      if (attempt === 3) throw error;
    }
  }
}
