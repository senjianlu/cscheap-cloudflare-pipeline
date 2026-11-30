// Cloudflare REST 客户端:D1 的查询接口与 R2 的对象接口。出站请求、时钟与等待都经依赖注入。
//
// 每个请求的结果分三种:
//   确定成功 —— 2xx(D1 还要求响应体 success: true);
//   确定被拒 —— 4xx(429 除外),或 2xx 而 success: false:不重试,抛 RejectedError;
//   结果未知 —— 网络错误、超时、5xx、429:服务端可能已经提交。调用方的写请求都是幂等的,所以这里直接
//               做有限次带退避的重放;重试用尽后抛 UnknownOutcomeError,由调用方决定如何报告。
// 令牌只放在请求头里,不进任何错误信息或日志。

export interface Runtime {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface Credentials {
  readonly accountId: string;
  readonly token: string;
}

export const API_BASE = 'https://api.cloudflare.com/client/v4';

/** 结果未知时的重放:首次之外再试 4 次,每次之前等待的毫秒数。 */
export const RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];
/** 单个请求的超时。 */
export const REQUEST_TIMEOUT_MS = 60_000;

/** 确定被拒:请求没有生效。 */
export class RejectedError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`接口拒绝了请求(HTTP ${status}${detail === '' ? '' : `:${detail}`})`);
    this.name = 'RejectedError';
    this.status = status;
  }
}

/** 结果未知:重试用尽,服务端是否已提交无法从本次请求得知。 */
export class UnknownOutcomeError extends Error {
  constructor(detail: string, retries = 0) {
    super(`请求结果未知(已重试 ${retries} 次):${detail}`);
    this.name = 'UnknownOutcomeError';
  }
}

interface ApiRequest {
  readonly method: 'GET' | 'PUT' | 'POST';
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array;
}

/**
 * 发出请求、读完响应体并交给 `interpret` 解释;「结果未知」时重放。
 * 结果未知包括:请求没有得到响应(网络错误、超时)、5xx、429、收到响应头之后响应体中途断开或超时,
 * 以及 `interpret` 返回 undefined(响应体读到了但不是预期的形状)。`interpret` 抛出的 RejectedError 不重试。
 * `replay = false` 时只发一次,结果未知即抛 UnknownOutcomeError,由调用方先核实再决定是否再试。
 */
async function send<T>(
  runtime: Runtime,
  credentials: Credentials,
  request: ApiRequest,
  interpret: (status: number, body: Uint8Array) => T | undefined,
  replay = true,
): Promise<T> {
  let last = '';
  const attempts = replay ? RETRY_DELAYS_MS.length + 1 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await runtime.sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
    let status: number;
    let body: Uint8Array;
    try {
      const response = await runtime.fetch(request.url, {
        method: request.method,
        headers: { ...request.headers, Authorization: `Bearer ${credentials.token}` },
        ...(request.body === undefined ? {} : { body: request.body }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      try {
        body = new Uint8Array(await response.arrayBuffer());
      } catch {
        // 响应头已到、响应体没读完:服务端可能已经提交。
        last = `HTTP ${status},响应体读取中断`;
        continue;
      }
    } catch {
      // 网络错误与超时:不引用底层错误的文本(它可能带请求细节),只记类别。
      last = '网络错误或超时';
      continue;
    }
    if (status >= 500 || status === 429) {
      last = `HTTP ${status}`;
      continue;
    }
    const result = interpret(status, body);
    if (result !== undefined) return result;
    last = `HTTP ${status},响应体无法解析`;
  }
  throw new UnknownOutcomeError(last, replay ? RETRY_DELAYS_MS.length : 0);
}

interface ApiEnvelope {
  readonly success?: boolean;
  readonly errors?: readonly { readonly code?: number; readonly message?: string }[];
  readonly result?: unknown;
}

const decoder = new TextDecoder();

function parseEnvelope(body: Uint8Array): ApiEnvelope | undefined {
  try {
    const value: unknown = JSON.parse(decoder.decode(body));
    return value !== null && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

function errorDetail(envelope: ApiEnvelope | undefined, credentials: Credentials): string {
  const text = (envelope?.errors ?? [])
    .map((error) => error.message ?? '')
    .filter((message) => message !== '')
    .join(';');
  // 接口的错误信息不应包含凭据;保险起见仍把令牌与账户标识替换掉。
  return text.replaceAll(credentials.token, '<令牌>').replaceAll(credentials.accountId, '<账户>');
}

export type SqlParam = string | number | null;

export interface QueryResult<Row> {
  readonly rows: Row[];
  /** 语句影响的行数(一个请求含多条语句时取第一条)。 */
  readonly changes: number;
}

export interface D1Client {
  /** 一个请求 = 一个事务:语句失败时整个请求不生效。 */
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
    /** replay: false = 结果未知时不重放,直接抛 UnknownOutcomeError(用于不能重复执行的语句)。 */
    options?: { readonly replay?: boolean },
  ): Promise<QueryResult<Row>>;
}

export function createD1Client(runtime: Runtime, credentials: Credentials, database: string): D1Client {
  const url = `${API_BASE}/accounts/${encodeURIComponent(credentials.accountId)}/d1/database/${encodeURIComponent(database)}/query`;
  return {
    query<Row>(sql: string, params: readonly SqlParam[] = [], options: { readonly replay?: boolean } = {}) {
      return send<QueryResult<Row>>(
        runtime,
        credentials,
        { method: 'POST', url, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sql, params }) },
        (status, body) => {
          const envelope = parseEnvelope(body);
          const ok = status >= 200 && status < 300;
          if (!ok || envelope?.success === false) throw new RejectedError(status, errorDetail(envelope, credentials));
          const first = Array.isArray(envelope?.result) ? (envelope.result as unknown[])[0] : undefined;
          // 2xx 但响应体不是预期的形状:请求多半已经生效,按结果未知处理(重放)。
          if (envelope?.success !== true || first === null || typeof first !== 'object') return undefined;
          const { results, meta } = first as { results?: unknown; meta?: { changes?: unknown } };
          return {
            rows: Array.isArray(results) ? (results as Row[]) : [],
            changes: typeof meta?.changes === 'number' ? meta.changes : 0,
          };
        },
        options.replay !== false,
      );
    },
  };
}

export interface R2Client {
  /** 读对象;不存在时返回 undefined。对象接口不支持 HEAD,存在性与大小都靠 GET 核对。 */
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

export function createR2Client(runtime: Runtime, credentials: Credentials, bucket: string): R2Client {
  const base = `${API_BASE}/accounts/${encodeURIComponent(credentials.accountId)}/r2/buckets/${encodeURIComponent(bucket)}/objects`;
  const objectUrl = (key: string): string => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
  return {
    async get(key) {
      const found = await send(runtime, credentials, { method: 'GET', url: objectUrl(key) }, (status, body) => {
        if (status === 404) return { bytes: undefined };
        if (status < 200 || status >= 300)
          throw new RejectedError(status, errorDetail(parseEnvelope(body), credentials));
        return { bytes: body };
      });
      return found.bytes;
    },
    async put(key, bytes, contentType) {
      await send(
        runtime,
        credentials,
        { method: 'PUT', url: objectUrl(key), headers: { 'Content-Type': contentType }, body: bytes },
        (status, body) => {
          if (status < 200 || status >= 300)
            throw new RejectedError(status, errorDetail(parseEnvelope(body), credentials));
          return true;
        },
      );
    },
  };
}
