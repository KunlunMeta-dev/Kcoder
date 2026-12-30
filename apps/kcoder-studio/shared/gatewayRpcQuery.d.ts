export interface GatewayRpcQuery {
  token: string;
  server?: string;
  channel?: 'runtime' | 'browser' | 'ssh-terminal';
  workspace?: string;
  channelObserver?: string;
  runtimeObserver?: string;
  runtimeMode?: 'observe';
}

export const WORKSPACE_RUNTIME_OBSERVATION_DEFERRED_CLOSE_CODE: 4409;
export function isGatewayRuntimeModeAllowed(params: URLSearchParams): boolean;
export function createGatewayRpcQuery(values: GatewayRpcQuery): URLSearchParams;
export function isGatewayRpcQuery(params: URLSearchParams): boolean;
