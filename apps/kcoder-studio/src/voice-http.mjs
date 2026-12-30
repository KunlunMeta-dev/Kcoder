export class VoiceRequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export async function readVoiceResponse(upstream, types, limit, allowError = false) {
  const reader = upstream.body?.getReader();
  try {
    if (
      !reader ||
      (!allowError && !upstream.ok) ||
      !types.has(upstream.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()) ||
      Number(upstream.headers.get('content-length')) > limit
    )
      throw new Error('Unexpected voice response');
    const chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('Voice response exceeded its limit');
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}
