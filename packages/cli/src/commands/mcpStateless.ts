import type { JsonRpcRequest } from './mcp.ts';
import { VERSION } from './shared.ts';

/*
 * MCP 2026-07-28 has no handshake: every request says in `_meta` which version it speaks and what
 * its sender can do, and is answered by itself. The older versions begin with `initialize` and stay
 * in `mcp.ts`. One process serves both, as the specification allows.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 */

type Answer = Record<string, unknown>;

export const SERVER_INFO = { name: 'salidium-mcp', version: VERSION };

const STATELESS_VERSION = '2026-07-28';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';

/** The tools change only with the program. Five minutes is what the specification shows for a list. */
const REUSE = { ttlMs: 300_000, cacheScope: 'public' };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function meta(req: JsonRpcRequest): Record<string, unknown> {
  return isObject(req.params?._meta) ? req.params._meta : {};
}

/** Whether `req` is of the version without a handshake. `initialize` always begins an older one. */
export function isStateless(req: JsonRpcRequest): boolean {
  if (req.method === 'initialize') return false;
  return req.method === 'server/discover' || meta(req)[VERSION_KEY] !== undefined;
}

/** `older` answers the same request for the versions before, which know the same tools. */
export async function answerStateless(
  req: JsonRpcRequest,
  older: (req: JsonRpcRequest) => Promise<Answer | null>,
): Promise<Answer | null> {
  const failed = (code: number, message: string, data?: Answer): Answer => ({
    jsonrpc: '2.0',
    id: req.id,
    error: { code, message, ...(data ? { data } : {}) },
  });
  const { [VERSION_KEY]: version, [CAPABILITIES_KEY]: capabilities } = meta(req);
  if (typeof version !== 'string' || !isObject(capabilities))
    return failed(-32602, `_meta must name ${VERSION_KEY} and ${CAPABILITIES_KEY}`);
  if (version !== STATELESS_VERSION)
    return failed(-32022, 'Unsupported protocol version', {
      supported: [STATELESS_VERSION],
      requested: version,
    });

  let result: Answer;
  if (req.method === 'server/discover')
    result = { supportedVersions: [STATELESS_VERSION], capabilities: { tools: {} }, ...REUSE };
  else if (req.method === 'tools/list' || req.method === 'tools/call') {
    const answer = await older(req);
    if (!isObject(answer?.result)) return answer;
    result = { ...answer.result, ...(req.method === 'tools/list' ? REUSE : {}) };
  } else return failed(-32601, `Method not found: ${req.method}`);
  return {
    jsonrpc: '2.0',
    id: req.id,
    result: { ...result, resultType: 'complete', _meta: { [SERVER_INFO_KEY]: SERVER_INFO } },
  };
}
