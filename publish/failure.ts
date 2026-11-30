// 发布侧命令的失败:原因码 + 停在哪一步。命令行据此输出并以 1 退出。
import { RejectedError, UnknownOutcomeError } from './client.ts';

/**
 * 原因码:
 * - bundle-invalid     版本包没有通过核对(没有发出任何请求)
 * - rejected           接口确定拒绝了请求(不重试)
 * - incomplete         某一步在重试用尽后仍未完成;只说明这一步没做完,不推断版本或指针的状态。重跑即可继续
 * - verify-failed      上传后读回的对象大小与版本包不符
 * - not-ready          就绪条件不满足(实际行数与 expected 不符等)
 * - conflict           指针已被别的发布或回滚改动,本次没有切换
 * - outcome-unknown    就绪或切换的请求结果未知,且回读也失败:实际状态无法确认
 * - no-pointer         该来源该频道从未激活过(回滚)
 * - no-target          没有可回滚的目标(回滚)
 * - target-invalid     目标版本不存在、未就绪或不属于该来源该频道(回滚)
 * - migration-failed   迁移被数据库拒绝
 */
export type ReasonCode =
  | 'bundle-invalid'
  | 'rejected'
  | 'incomplete'
  | 'verify-failed'
  | 'not-ready'
  | 'conflict'
  | 'outcome-unknown'
  | 'no-pointer'
  | 'no-target'
  | 'target-invalid'
  | 'migration-failed';

export class PublishFailure extends Error {
  readonly reason: ReasonCode;
  readonly step: string;
  constructor(reason: ReasonCode, step: string, message: string) {
    super(message);
    this.name = 'PublishFailure';
    this.reason = reason;
    this.step = step;
  }
}

/** 把客户端的两类错误换成带步骤的失败;其他错误原样抛出。 */
export function failureOf(error: unknown, step: string): PublishFailure | undefined {
  if (error instanceof RejectedError) return new PublishFailure('rejected', step, error.message);
  if (error instanceof UnknownOutcomeError) {
    return new PublishFailure('incomplete', step, `${error.message};这一步没有完成,重跑同一条命令可继续`);
  }
  return undefined;
}

/** 执行一步;客户端错误换成带该步骤名的失败。 */
export async function inStep<T>(step: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw failureOf(error, step) ?? error;
  }
}

export type Log = (line: string) => void;

/** 记一步的日志:步骤名、计数与耗时。 */
export async function timed<T>(
  log: Log,
  now: () => Date,
  step: string,
  run: () => Promise<T>,
  describe: (result: T) => string,
): Promise<T> {
  const started = now().getTime();
  const result = await inStep(step, run);
  log(`[${step}] ${describe(result)},耗时 ${now().getTime() - started} ms`);
  return result;
}
