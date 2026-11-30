// 回滚:只改指针,不删任何数据。目标必须是同来源同频道且已就绪的版本(条件在契约的语句里;
// 回滚与切换是同一条语句,movePointer 在已有指针行时执行的就是它)。
import { normalizeUtc } from '../contract/index.ts';
import { type Credentials, type Runtime, createD1Client } from './client.ts';
import { type Log, PublishFailure, inStep } from './failure.ts';
import { movePointer, readPointer } from './pointer.ts';

export interface RollbackOptions {
  readonly database: string;
  readonly source: string;
  readonly channel: string;
  /** 目标版本;缺省取指针的 previous_release。 */
  readonly to?: string;
}

export interface RollbackResult {
  readonly target: string;
  readonly outcome: 'activated' | 'already-current';
}

export async function rollback(
  options: RollbackOptions,
  context: { runtime: Runtime; credentials: Credentials; log: Log },
): Promise<RollbackResult> {
  const { runtime, credentials, log } = context;
  const d1 = createD1Client(runtime, credentials, options.database);
  const step = '回滚';

  const pointer = await inStep('读取指针', () => readPointer(d1, options.source, options.channel));
  if (pointer === undefined) {
    throw new PublishFailure('no-pointer', step, '该来源该频道从未激活过,没有可回滚的指针');
  }
  const target = options.to ?? pointer.previous_release;
  if (target === null) {
    throw new PublishFailure('no-target', step, '指针没有上一个版本;请用 --to 指定目标版本');
  }

  // 目标一经解析就固定下来:此后任何「请重跑」的指引都带显式的 --to。不带 --to 的命令每次重新取指针的
  // previous_release,切换若其实已经生效,重跑它会把刚撤下的版本再激活回来。
  const explicit = `rollback --database <同一个库> --source ${options.source} --channel ${options.channel} --to ${target}`;
  const at = normalizeUtc(runtime.now().toISOString());
  if (at === undefined) throw new Error('时钟返回了非法时间');
  const moved = await movePointer(d1, {
    step,
    target,
    source: options.source,
    channel: options.channel,
    expected: pointer.current_release,
    at,
    recovery:
      `本次回滚的目标是版本 ${target}。请稍后用显式目标重跑:${explicit}` +
      '(不要重跑不带 --to 的命令:切换若已生效,默认目标会变成刚撤下的版本)',
  });
  if (moved.outcome === 'rejected') {
    if (moved.pointer?.current_release !== pointer.current_release) {
      throw new PublishFailure('conflict', step, '指针在本次回滚开始之后被改动,本次没有切换');
    }
    if (!moved.confirmed) {
      throw new PublishFailure(
        'incomplete',
        step,
        `切换请求的结果未知,回读到指针尚未改动;要继续请用显式目标重跑:${explicit}`,
      );
    }
    throw new PublishFailure('target-invalid', step, '目标版本不存在、尚未就绪,或不属于该来源该频道;指针未改动');
  }
  log(`[${step}] ${moved.outcome === 'activated' ? '指针已指向' : '指针原本就指向'}版本 ${target}`);
  return { target, outcome: moved.outcome };
}
