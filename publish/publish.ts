// 发布:把一个版本包写入 D1 / R2,核对后置为就绪,再切换频道指针。
//
// 写入全部是幂等补齐、没有删除:同一个 releaseId 的每一行由版本包唯一确定,所以每一步不论版本行处于什么状态
// 都执行一遍,已完成的部分只是被确认。中断后原样重跑同一条命令即可继续;同一个包并发发布也是安全的。
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUNDLE_MANIFEST_FILE,
  BUNDLE_OBJECTS_DIR,
  BUNDLE_TABLES,
  type BatchTable,
  type BundleManifest,
  type BundleReader,
  type BundleRow,
  COUNT_RELEASE_ROWS_SQL,
  INSERT_RELEASE_SQL,
  MARK_ASSETS_VERIFIED_SQL,
  MARK_READY_SQL,
  ObjectRow,
  READ_RELEASE_SQL,
  ReleaseRow,
  batchInsertSql,
  batchRowValues,
  bundleAssetPath,
  bundleRowsPath,
  manifestKey,
  normalizeUtc,
  parseBundleRows,
  rowParams,
  utf8ByteLength,
  verifyBundle,
} from '../contract/index.ts';
import {
  type Credentials,
  type D1Client,
  type R2Client,
  RejectedError,
  type Runtime,
  type SqlParam,
  UnknownOutcomeError,
  createD1Client,
  createR2Client,
} from './client.ts';
import { type Log, PublishFailure, inStep, timed } from './failure.ts';
import { movePointer, readPointer } from './pointer.ts';

/** 分批上限:一个请求一个事务;单个 JSON 参数不超过 1 MB 且不超过 2000 行。 */
export const BATCH_LIMITS = { maxRows: 2000, maxBytes: 1_000_000 } as const;

/** 资源步骤同时处理的资源数上限。其余步骤串行。 */
export const ASSET_CONCURRENCY = 6;

/**
 * 以有限并发对每一项执行 `run`。任一项失败后不再开始新的项,等已开始的项结束,再原样抛出最先发生的那个错误
 * (所以失败的分类与串行时相同)。
 */
export async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next] as T;
      next += 1;
      try {
        await run(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
}

export interface PublishOptions {
  readonly bundleDir: string;
  readonly database: string;
  readonly bucket: string;
  /** false = 只写到就绪,不动指针。 */
  readonly activate: boolean;
  /** 分批上限;缺省为 BATCH_LIMITS(测试用较小的值制造多批)。 */
  readonly batch?: { readonly maxRows: number; readonly maxBytes: number };
}

export interface PublishContext {
  readonly runtime: Runtime;
  readonly credentials: Credentials;
  readonly log: Log;
}

export interface PublishResult {
  readonly releaseId: string;
  readonly activation: 'activated' | 'already-current' | 'skipped';
}

/** 用文件系统实现契约的 BundleReader。 */
export function directoryReader(dir: string): BundleReader {
  const list = (base: string): string[] =>
    readdirSync(join(dir, ...base.split('/')), { withFileTypes: true }).flatMap((entry) => {
      const path = base === '' ? entry.name : `${base}/${entry.name}`;
      return entry.isDirectory() ? list(path) : [path];
    });
  return {
    list: () => Promise.resolve(list('')),
    read: (path) => Promise.resolve(new Uint8Array(readFileSync(join(dir, ...path.split('/'))))),
  };
}

/** 把行切成批:每批的 JSON 文本不超过 maxBytes、行数不超过 maxRows(单行就超限时它独占一批)。 */
export function splitBatches(
  rows: readonly (readonly SqlParam[])[],
  limits: { readonly maxRows: number; readonly maxBytes: number },
): string[] {
  const batches: string[] = [];
  let current: string[] = [];
  let bytes = 2; // 方括号
  const flush = (): void => {
    if (current.length > 0) batches.push(`[${current.join(',')}]`);
    current = [];
    bytes = 2;
  };
  for (const row of rows) {
    const text = JSON.stringify(row);
    const size = utf8ByteLength(text) + 1; // 逗号
    if (current.length > 0 && (current.length >= limits.maxRows || bytes + size > limits.maxBytes)) flush();
    current.push(text);
    bytes += size;
  }
  flush();
  return batches;
}

const decoder = new TextDecoder();

function nowText(runtime: Runtime): string {
  const text = normalizeUtc(runtime.now().toISOString());
  if (text === undefined) throw new Error('时钟返回了非法时间');
  return text;
}

interface ReleaseState {
  readonly status: string;
  readonly assets_verified: number;
}

async function readRelease(d1: D1Client, releaseId: string): Promise<ReleaseState | undefined> {
  return (await d1.query<ReleaseState>(READ_RELEASE_SQL, [releaseId])).rows[0];
}

/** 确认桶里的对象与给定字节大小相符;不存在或不符则上传并读回核对。返回是否上传。 */
async function ensureObject(
  r2: R2Client,
  step: string,
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<boolean> {
  const existing = await r2.get(key);
  if (existing?.byteLength === bytes.byteLength) return false;
  await r2.put(key, bytes, contentType);
  const stored = await r2.get(key);
  if (stored?.byteLength !== bytes.byteLength) {
    throw new PublishFailure('verify-failed', step, `上传后读回的对象大小与版本包不符:${key}`);
  }
  return true;
}

async function writeBatches(
  d1: D1Client,
  table: BatchTable,
  rows: readonly (readonly SqlParam[])[],
  limits: { readonly maxRows: number; readonly maxBytes: number },
  releaseId?: string,
): Promise<{ batches: number; inserted: number }> {
  const sql = batchInsertSql(table);
  let inserted = 0;
  const batches = splitBatches(rows, limits);
  for (const batch of batches) {
    // 影响 0 行不算错:行已存在,或版本已就绪;是否写齐由就绪时的计数核对判定。
    inserted += (await d1.query(sql, releaseId === undefined ? [batch] : [batch, releaseId])).changes;
  }
  return { batches: batches.length, inserted };
}

async function describeMissing(d1: D1Client, manifest: BundleManifest): Promise<string> {
  const counts = (await d1.query<Record<string, number>>(COUNT_RELEASE_ROWS_SQL, [manifest.releaseId])).rows[0] ?? {};
  const differences = Object.entries(manifest.expected)
    .filter(([name, expected]) => counts[name] !== expected)
    .map(([name, expected]) => `${name} 实际 ${counts[name] ?? '?'} / 应有 ${expected}`);
  return differences.length > 0 ? differences.join(';') : '各表行数相符(可能是资源未核对,或被引用的正文对象缺失)';
}

/**
 * 发布一个版本包。成功时返回版本标识与激活结果;失败时抛 PublishFailure(原因码 + 停在哪一步),
 * 不做任何回退操作。
 */
export async function publishBundle(options: PublishOptions, context: PublishContext): Promise<PublishResult> {
  const { runtime, credentials, log } = context;
  const limits = options.batch ?? BATCH_LIMITS;
  const reader = directoryReader(options.bundleDir);

  // 入口一:核对版本包。不通过即失败,不发任何请求。
  const verified = await verifyBundle(reader);
  if (!verified.ok) {
    throw new PublishFailure('bundle-invalid', '核对版本包', `版本包未通过核对:${verified.problems.join(';')}`);
  }
  const { manifest } = verified;
  const { releaseId, source, channel } = manifest;
  const rows = {} as { [T in (typeof BUNDLE_TABLES)[number]]: BundleRow<T>[] };
  for (const table of BUNDLE_TABLES) {
    (rows[table] as BundleRow[]) = parseBundleRows(table, decoder.decode(await reader.read(bundleRowsPath(table))));
  }
  log(`[核对版本包] 版本 ${releaseId},来源 ${source},频道 ${channel}`);

  const d1 = createD1Client(runtime, credentials, options.database);
  const r2 = createR2Client(runtime, credentials, options.bucket);
  const clock = runtime.now;

  // 入口二、三:读一次指针并记下此刻的 current_release(激活时的冲突判定以它为准);读该版本的版本行。
  const entry = await timed(
    log,
    clock,
    '读取现状',
    async () => ({ pointer: await readPointer(d1, source, channel), release: await readRelease(d1, releaseId) }),
    (state) => `指针${state.pointer === undefined ? '不存在' : '已存在'},版本行${state.release?.status ?? '不存在'}`,
  );
  const expectedCurrent = entry.pointer?.current_release;

  // 1. 资源:以有限并发逐个核对存在与大小,缺的上传并读回(每个资源内部仍是「查 → 传 → 核对」)。
  await timed(
    log,
    clock,
    '资源',
    async () => {
      let uploaded = 0;
      await forEachLimited(rows.release_assets, ASSET_CONCURRENCY, async (asset) => {
        const key = bundleAssetPath(asset.sha256, asset.name);
        if (await ensureObject(r2, '资源', key, await reader.read(key), asset.mime)) uploaded += 1;
      });
      return uploaded;
    },
    (uploaded) => `共 ${rows.release_assets.length} 个,上传 ${uploaded} 个`,
  );

  // 2. 正文对象:内容寻址,已存在则跳过。不带版本状态的条件。
  await timed(
    log,
    clock,
    '正文对象',
    async () => {
      const objects: SqlParam[][] = [];
      for (const file of manifest.files) {
        if (!file.path.startsWith(`${BUNDLE_OBJECTS_DIR}/`)) continue;
        const row = ObjectRow.parse({
          sha256: file.path.slice(BUNDLE_OBJECTS_DIR.length + 1, -'.json'.length),
          kind: 'page',
          size: file.size,
          body: decoder.decode(await reader.read(file.path)),
        });
        objects.push(batchRowValues('objects', row));
      }
      return { total: objects.length, ...(await writeBatches(d1, 'objects', objects, limits)) };
    },
    (result) => `共 ${result.total} 个,${result.batches} 批,新写入 ${result.inserted} 行`,
  );

  // 3. 版本行:已存在则不动。
  await timed(
    log,
    clock,
    '版本行',
    async () => {
      const release = ReleaseRow.parse({
        release_id: releaseId,
        source,
        channel,
        commit_sha: manifest.commit,
        contract_version: manifest.contractVersion,
        status: 'writing',
        expected: manifest.expected,
        assets_verified: 0,
        site: manifest.site,
        created_at: nowText(runtime),
      });
      return (await d1.query(INSERT_RELEASE_SQL, rowParams('releases', release))).changes;
    },
    (changes) => (changes === 1 ? '已创建' : '已存在'),
  );

  // 4. 各表行:只在版本仍为 writing 时生效(条件在语句里)。
  for (const table of BUNDLE_TABLES) {
    const values = rows[table].map((row) => batchRowValues(table, row));
    await timed(
      log,
      clock,
      `表 ${table}`,
      () => writeBatches(d1, table, values, limits, releaseId),
      (result) => `共 ${values.length} 行,${result.batches} 批,新写入 ${result.inserted} 行`,
    );
  }

  // 5. 清单:内容即包里的 release.json。
  await timed(
    log,
    clock,
    '清单',
    async () =>
      ensureObject(
        r2,
        '清单',
        manifestKey(source, releaseId),
        await reader.read(BUNDLE_MANIFEST_FILE),
        'application/json',
      ),
    (uploaded) => (uploaded ? '已写入' : '已存在'),
  );

  // 6. 资源已核对(已是 1 或版本已就绪时为空操作)。
  await timed(
    log,
    clock,
    '资源已核对',
    async () => (await d1.query(MARK_ASSETS_VERIFIED_SQL, [releaseId])).changes,
    (changes) => (changes === 1 ? '已置位' : '无需改动'),
  );

  // 7. 就绪:执行就绪语句后回读版本行。请求结果未知时也先回读,能核定就按核定的结果报告。
  const readyStep = '就绪';
  const readyStarted = clock().getTime();
  let readyKnown = true;
  try {
    await d1.query(MARK_READY_SQL, [releaseId]);
  } catch (error) {
    if (error instanceof RejectedError) throw new PublishFailure('rejected', readyStep, error.message);
    if (!(error instanceof UnknownOutcomeError)) throw error;
    readyKnown = false;
  }
  let state: ReleaseState | undefined;
  try {
    state = await readRelease(d1, releaseId);
  } catch (error) {
    if (!(error instanceof RejectedError) && !(error instanceof UnknownOutcomeError)) throw error;
    throw new PublishFailure(
      'outcome-unknown',
      readyStep,
      '回读版本行失败:版本是否已就绪无法确认。请稍后重跑同一条命令,它会报告实际结果',
    );
  }
  if (state?.status !== 'ready') {
    if (!readyKnown) {
      throw new PublishFailure('incomplete', readyStep, '就绪请求的结果未知,回读到版本仍未就绪;重跑同一条命令可继续');
    }
    const detail = await inStep(readyStep, () => describeMissing(d1, manifest));
    throw new PublishFailure('not-ready', readyStep, `就绪条件不满足:${detail}`);
  }
  log(`[${readyStep}] 版本已就绪,耗时 ${clock().getTime() - readyStarted} ms`);

  if (!options.activate) {
    log('[激活] 已跳过(--no-activate),指针未动');
    return { releaseId, activation: 'skipped' };
  }

  // 8. 激活:以入口记下的旧值做条件切换,回读后判定。冲突不重试。
  const activateStep = '激活';
  const activateStarted = clock().getTime();
  const moved = await movePointer(d1, {
    step: activateStep,
    target: releaseId,
    source,
    channel,
    expected: expectedCurrent,
    at: nowText(runtime),
    // 重跑 publish 发布的仍是同一个版本包(目标由包的 releaseId 决定),意图不变。
    recovery: `请稍后用同一个版本包重跑 publish(目标仍是版本 ${releaseId}),它会报告实际结果`,
  });
  if (moved.outcome === 'rejected') {
    if (!moved.confirmed && moved.pointer?.current_release === expectedCurrent) {
      throw new PublishFailure(
        'incomplete',
        activateStep,
        '切换请求的结果未知,回读到指针尚未指向本版本;重跑同一条命令可继续',
      );
    }
    throw new PublishFailure(
      'conflict',
      activateStep,
      '指针在本次发布开始之后被别的发布或回滚改动,本次没有切换;版本已就绪,可重新发布或用 rollback --to 指向它',
    );
  }
  log(
    `[${activateStep}] ${moved.outcome === 'activated' ? '指针已指向本版本' : '已是当前版本,指针未改动'},` +
      `耗时 ${clock().getTime() - activateStarted} ms`,
  );
  return { releaseId, activation: moved.outcome };
}
