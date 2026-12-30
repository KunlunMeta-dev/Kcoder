import { sessionAddressExpectation } from '../../../../shared/sessionAddressExpectation.mjs';
import { sessionAddressKey, type SessionAddress } from '../../../../shared/peerAgentMessage';

/** Route data only narrows a later authenticated connection. Invalid data is not absence. */
export function parseExpectedSessionAddress(value: unknown, threadId: string): Readonly<SessionAddress> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value || value.length > 2048)
    throw new Error('SESSION_ADDRESS_EXPECTATION_INVALID');
  return sessionAddressExpectation(JSON.parse(value), threadId);
}

export function sameExpectedSessionAddress(left: SessionAddress | undefined, right: SessionAddress | undefined): boolean {
  return left === undefined || right === undefined ? left === right : sessionAddressKey(left) === sessionAddressKey(right);
}
