// 发布测试的替身:实现 D1 查询接口与 R2 对象接口的请求 / 响应形状,背后是本地 D1(miniflare)与内存里的对象表。
// 行为以可行性实测为准:一个请求一个事务、失败整体不生效;一条语句超过 100 个绑定参数被拒;返回 meta.changes;
// R2 的 GET 不存在返回 404、HEAD 返回 405;D1 的列库接口按名字过滤(子串匹配,调用方须再按名字精确比较)。
// 可按请求注入故障。不访问任何远端资源。
import type { CliIo, CliRuntime } from '../cli.ts';
import { main } from '../cli.ts';
import { RELEASE_SCOPED_TABLES } from '../contract/index.ts';
import { API_BASE } from '../publish/client.ts';
import { type TestDb, openTestDb } from './d1.ts';

export const ACCOUNT = 'test-account';
export const TOKEN = 'test-token-0123456789';
/** 测试库的标识(UUID 形状,命令行据此不做库名解析)与库名。 */
export const DATABASE = '0a0a0a0a-0000-4000-8000-00000000000d';
export const DATABASE_NAME = 'test-database';
export const BUCKET = 'test-bucket';
export const FIXED_NOW = '2026-03-01T00:00:00.000Z';

type Param = string | number | null;

export interface FakeRequest {
  /** 从 0 起的序号(按到达替身的先后)。 */
  readonly index: number;
  readonly service: 'd1' | 'r2';
  readonly method: string;
  /** D1 查询:请求路径里的库标识。 */
  readonly database?: string;
  /** D1 列库:查询参数里的库名。 */
  readonly listName?: string;
  /** R2:桶名与对象键。 */
  readonly bucket?: string;
  readonly key?: string;
  /** D1:语句与参数。 */
  readonly sql?: string;
  readonly params?: readonly Param[];
}

/**
 * 故障:
 * - status  不执行请求,直接返回该状态码(4xx = 确定被拒;5xx / 429 = 结果未知);
 * - network 不执行请求,抛网络错误;
 * - lost    执行请求(服务端已提交),然后抛网络错误(响应丢失);
 * - cut     执行请求(服务端已提交),返回原本的状态码与响应头,但响应体传到一半断开。
 */
export type Fault = { kind: 'status'; status: number } | { kind: 'network' } | { kind: 'lost' } | { kind: 'cut' };

export interface StoredObject {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface FakeDatabase {
  readonly uuid: string;
  readonly name: string;
}

export interface FakeCloudflare {
  readonly db: TestDb;
  /** 列库接口返回的库(只有 DATABASE 背后有真实的表;别的标识的查询返回 404)。 */
  databases: FakeDatabase[];
  readonly buckets: Map<string, Map<string, StoredObject>>;
  /** 到达替身的全部请求(含被注入故障的)。 */
  readonly requests: FakeRequest[];
  /** 决定某个请求的故障;返回 undefined = 正常执行。 */
  fault: ((request: FakeRequest) => Fault | undefined) | undefined;
  /** 请求执行之前的钩子(例如在某个时刻插入一次别的切换)。 */
  before: ((request: FakeRequest) => Promise<void> | void) | undefined;
  /** 等待的毫秒数记录(替身的 sleep 不真的等待)。 */
  readonly sleeps: number[];
  readonly fetch: typeof fetch;
  runtime(overrides?: Partial<CliRuntime>): CliRuntime;
  /** 清空库里的数据、桶与请求记录,保留表结构。 */
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function apiError(status: number, message: string): Response {
  return json(status, { success: false, errors: [{ code: status === 401 ? 10000 : 7500, message }], result: [] });
}

/** 去掉末尾分号后按分号拆开(测试里的语句不含带分号的字符串字面量)。 */
function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

export async function openFake(options: { migrate?: boolean } = {}): Promise<FakeCloudflare> {
  const db = await openTestDb(options);
  const buckets = new Map<string, Map<string, StoredObject>>();
  const requests: FakeRequest[] = [];
  const sleeps: number[] = [];
  const bucketOf = (name: string): Map<string, StoredObject> => {
    let bucket = buckets.get(name);
    if (bucket === undefined) {
      bucket = new Map<string, StoredObject>();
      buckets.set(name, bucket);
    }
    return bucket;
  };

  async function execute(request: FakeRequest, body: Uint8Array | undefined, contentType: string): Promise<Response> {
    if (request.service === 'd1') {
      const params = request.params ?? [];
      if (params.length > 100) return apiError(400, 'too many SQL variables');
      const statements = splitStatements(request.sql ?? '');
      if (statements.length > 1 && params.length > 0) return apiError(400, '替身不支持多语句请求带参数');
      try {
        const results = await db.transaction(statements.map((sql) => ({ sql, params })));
        return json(200, {
          success: true,
          errors: [],
          messages: [],
          result: results.map((result) => ({
            results: result.rows,
            success: true,
            meta: { changes: result.changes },
          })),
        });
      } catch (error) {
        return apiError(400, error instanceof Error ? error.message : 'SQL error');
      }
    }
    const bucket = bucketOf(request.bucket ?? '');
    const key = request.key ?? '';
    if (request.method === 'GET') {
      const stored = bucket.get(key);
      if (stored === undefined) return apiError(404, 'The specified key does not exist.');
      return new Response(stored.bytes.slice(), { status: 200, headers: { 'Content-Type': stored.contentType } });
    }
    if (request.method === 'PUT') {
      bucket.set(key, { bytes: (body ?? new Uint8Array()).slice(), contentType });
      return json(200, { success: true, errors: [], messages: [], result: {} });
    }
    return apiError(405, 'Method not allowed');
  }

  const defaultDatabases = (): FakeDatabase[] => [{ uuid: DATABASE, name: DATABASE_NAME }];

  const fake: FakeCloudflare = {
    db,
    databases: defaultDatabases(),
    buckets,
    requests,
    sleeps,
    fault: undefined,
    before: undefined,
    fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const prefix = `${new URL(API_BASE).pathname}/accounts/${ACCOUNT}/`;
      if (!url.href.startsWith(API_BASE) || !url.pathname.startsWith(prefix)) return apiError(404, 'Not found');
      const rest = url.pathname.slice(prefix.length).split('/').map(decodeURIComponent);

      let body: Uint8Array | undefined;
      if (typeof init?.body === 'string') body = new TextEncoder().encode(init.body);
      else if (init?.body instanceof Uint8Array) body = init.body;

      let request: FakeRequest;
      if (rest[0] === 'd1' && rest[1] === 'database' && rest.length === 2 && method === 'GET') {
        request = { index: requests.length, service: 'd1', method, listName: url.searchParams.get('name') ?? '' };
      } else if (rest[0] === 'd1' && rest[1] === 'database' && rest[3] === 'query' && rest.length === 4) {
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { sql: string; params?: Param[] };
        request = {
          index: requests.length,
          service: 'd1',
          method,
          database: rest[2] ?? '',
          sql: parsed.sql,
          params: parsed.params ?? [],
        };
      } else if (rest[0] === 'r2' && rest[1] === 'buckets' && rest[3] === 'objects' && rest.length > 4) {
        request = {
          index: requests.length,
          service: 'r2',
          method,
          bucket: rest[2] ?? '',
          key: rest.slice(4).join('/'),
        };
      } else {
        return apiError(404, 'Not found');
      }
      requests.push(request);

      if (headers.get('Authorization') !== `Bearer ${TOKEN}`) return apiError(401, 'Authentication error');
      await fake.before?.(request);
      const fault = fake.fault?.(request);
      if (fault?.kind === 'status') return apiError(fault.status, `injected ${fault.status}`);
      if (fault?.kind === 'network') throw new TypeError('fetch failed');
      if (request.listName !== undefined) {
        const listName = request.listName;
        const found = fake.databases.filter((entry) => entry.name.includes(listName));
        return json(200, {
          success: true,
          errors: [],
          messages: [],
          result: found.map((entry) => ({ uuid: entry.uuid, name: entry.name, version: 'production' })),
          result_info: { page: 1, per_page: 1000, count: found.length, total_count: found.length },
        });
      }
      if (request.service === 'd1' && request.database !== DATABASE) {
        return apiError(404, 'The database could not be found.');
      }
      const response = await execute(request, body, headers.get('Content-Type') ?? '');
      if (fault?.kind === 'lost') throw new TypeError('fetch failed');
      if (fault?.kind === 'cut') {
        const whole = new Uint8Array(await response.arrayBuffer());
        const half = whole.slice(0, Math.floor(whole.byteLength / 2));
        let sent = false;
        // 先给出前一半,下一次读取时连接断开。
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(new TypeError('terminated'));
            sent = true;
            controller.enqueue(half);
          },
        });
        return new Response(body, { status: response.status, headers: response.headers });
      }
      return response;
    },
    runtime(overrides = {}) {
      return {
        env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
        fetch: fake.fetch,
        now: () => new Date(FIXED_NOW),
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        ...overrides,
      };
    },
    async reset() {
      await db.transaction(
        ['channel_pointers', ...RELEASE_SCOPED_TABLES, 'releases', 'objects'].map((table) => ({
          sql: `DELETE FROM ${table}`,
        })),
      );
      buckets.clear();
      requests.length = 0;
      sleeps.length = 0;
      fake.databases = defaultDatabases();
      fake.fault = undefined;
      fake.before = undefined;
    },
    dispose: () => db.dispose(),
  };
  return fake;
}

// ---- 运行命令行 ----

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** 在本进程内运行命令行入口,出站请求走替身;逐场景记录命令的形状与退出码(证据)。 */
export async function run(
  scenario: string,
  fake: FakeCloudflare,
  args: readonly string[],
  overrides?: Partial<CliRuntime>,
): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  const io: CliIo = { stdout: (text) => void (stdout += text), stderr: (text) => void (stderr += text) };
  const code = await main(args, io, fake.runtime(overrides));
  const shown = args.map((arg) =>
    arg.startsWith('/') ? '<目录>' : /^[0-9a-f]{64}$/.test(arg) ? '<releaseId>' : arg === DATABASE ? '<库标识>' : arg,
  );
  const reason = /原因码 ([a-z-]+)/.exec(stderr)?.[1];
  console.log(
    `[场景] ${scenario} | 命令: ${shown.join(' ')} | 退出码: ${code}${reason === undefined ? '' : ` | 原因码: ${reason}`}`,
  );
  return { code, stdout, stderr };
}

export function publishArgs(bundleDir: string, ...extra: string[]): string[] {
  return ['publish', bundleDir, '--database', DATABASE, '--bucket', BUCKET, ...extra];
}

// ---- 断言用的快照 ----

const SNAPSHOT_ORDER: Record<string, string> = {
  releases: 'release_id',
  channel_pointers: 'source, channel',
  objects: 'sha256',
  entries: 'release_id, type, id',
  entry_locales: 'release_id, type, id, locale',
  entry_tags: 'release_id, tag, type, id',
  links: 'release_id, source_type, source_id, source_locale, target_type, target_key, rel',
  redirects: 'release_id, locale, from_path',
  release_assets: 'release_id, sha256, name',
  taxonomy_terms: 'release_id, vocabulary, term',
  nav: 'release_id, locale',
};

/** 库里全部表的全部行(按主键排序)与各桶里的对象(键 → 字节的十六进制与类型)。 */
export async function snapshot(fake: FakeCloudflare): Promise<Record<string, unknown>> {
  const tables: Record<string, unknown> = {};
  for (const [table, order] of Object.entries(SNAPSHOT_ORDER)) {
    tables[table] = await fake.db.all(`SELECT * FROM ${table} ORDER BY ${order}`);
  }
  const objects: Record<string, unknown> = {};
  for (const [name, bucket] of [...fake.buckets].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const key of [...bucket.keys()].sort()) {
      const stored = bucket.get(key);
      if (stored === undefined) continue;
      objects[`${name}/${key}`] = {
        contentType: stored.contentType,
        hex: Buffer.from(stored.bytes).toString('hex'),
      };
    }
  }
  return { tables, objects };
}

export interface PointerRow {
  current_release: string;
  previous_release: string | null;
  activated_at: string;
}

export function pointerOf(
  fake: FakeCloudflare,
  source = 'example',
  channel = 'production',
): Promise<PointerRow | null> {
  return fake.db.first<PointerRow>(
    'SELECT current_release, previous_release, activated_at FROM channel_pointers WHERE source = ?1 AND channel = ?2',
    source,
    channel,
  );
}

export async function releaseStatus(fake: FakeCloudflare, releaseId: string): Promise<string | undefined> {
  const row = await fake.db.first<{ status: string }>('SELECT status FROM releases WHERE release_id = ?1', releaseId);
  return row?.status;
}

// ---- 两个进程按请求交错 ----

/**
 * 把一个进程的出站请求变成「放行一个、走一个」。进程可能同时发出多个请求(资源步骤有限并发),
 * 它们排队等待,每次只放行最早的一个。
 */
export class Paced {
  private readonly waiting: { go: () => void; completed: Promise<void> }[] = [];
  finished = false;
  /** 已放行的请求数。 */
  released = 0;
  readonly fetch: typeof fetch;

  constructor(inner: typeof fetch) {
    this.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      let complete: () => void = () => undefined;
      const completed = new Promise<void>((resolve) => {
        complete = resolve;
      });
      await new Promise<void>((go) => {
        this.waiting.push({ go, completed });
      });
      try {
        return await inner(input, init);
      } finally {
        complete();
      }
    };
  }

  /** 放行下一个请求并等它完成;进程已结束时返回 false。 */
  async step(): Promise<boolean> {
    while (this.waiting.length === 0 && !this.finished) await new Promise((tick) => setImmediate(tick));
    const next = this.waiting.shift();
    if (next === undefined) return false;
    this.released += 1;
    next.go();
    await next.completed;
    return true;
  }

  /** 一直放行到进程结束。 */
  async drain(): Promise<void> {
    while (await this.step());
  }
}
