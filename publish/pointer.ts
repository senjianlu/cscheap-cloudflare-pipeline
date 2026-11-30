// 频道指针:读取,以及「执行切换语句 → 回读 → 判定」。发布的激活与回滚共用。
import {
  ACTIVATE_FIRST_SQL,
  type ActivationOutcome,
  READ_POINTER_SQL,
  SWITCH_POINTER_SQL,
  judgeActivation,
} from '../contract/index.ts';
import { type D1Client, RejectedError, UnknownOutcomeError } from './client.ts';
import { PublishFailure } from './failure.ts';

export interface Pointer {
  readonly current_release: string;
  readonly previous_release: string | null;
  readonly activated_at: string;
}

export async function readPointer(d1: D1Client, source: string, channel: string): Promise<Pointer | undefined> {
  const { rows } = await d1.query<Pointer>(READ_POINTER_SQL, [source, channel]);
  return rows[0];
}

export interface MoveResult {
  /** `rejected` = 指针没有指向目标(冲突或目标不合格)。 */
  readonly outcome: ActivationOutcome;
  /** 回读到的指针。 */
  readonly pointer: Pointer | undefined;
  /** 切换请求是否得到了确定的响应;false = 结果未知,结论只来自回读。 */
  readonly confirmed: boolean;
}

/**
 * 把指针指向 `target`。`expected` 是调用方此前读到的 current_release(没有指针行时为 undefined):
 * 没有指针行走首次激活,否则以它为旧值做带条件的切换。执行后一律回读指针,用契约的 judgeActivation 判定。
 *
 * 切换请求结果未知(重试用尽)时不下结论,先回读:指针已指向目标即成功;回读也失败则抛 outcome-unknown,
 * 说明「指针是否已切换无法确认」,并附上调用方给的恢复指引。
 */
export async function movePointer(
  d1: D1Client,
  input: {
    step: string;
    target: string;
    source: string;
    channel: string;
    expected: string | undefined;
    at: string;
    /**
     * 结果无法确认时给用户的恢复指引。必须保持本次的意图:目标已经解析出来的操作(如默认回滚)
     * 要给出带显式目标的命令,不能让用户重跑一条会重新解析目标的命令。
     */
    recovery: string;
  },
): Promise<MoveResult> {
  const { step, target, source, channel, expected, at, recovery } = input;
  let changes: number | undefined;
  try {
    const result =
      expected === undefined
        ? await d1.query(ACTIVATE_FIRST_SQL, [target, source, channel, at])
        : await d1.query(SWITCH_POINTER_SQL, [target, source, channel, expected, at]);
    changes = result.changes;
  } catch (error) {
    if (error instanceof RejectedError) throw new PublishFailure('rejected', step, error.message);
    if (!(error instanceof UnknownOutcomeError)) throw error;
  }

  let pointer: Pointer | undefined;
  try {
    pointer = await readPointer(d1, source, channel);
  } catch (error) {
    if (!(error instanceof RejectedError) && !(error instanceof UnknownOutcomeError)) throw error;
    throw new PublishFailure(
      'outcome-unknown',
      step,
      changes === undefined
        ? `切换请求的结果未知,回读指针也失败:指针是否已切换无法确认。${recovery}`
        : `切换请求已返回,但回读指针失败:指针当前的值无法确认。${recovery}`,
    );
  }

  if (changes === undefined) {
    // 不知道语句是否生效:只看回读到的指针。
    return { outcome: pointer?.current_release === target ? 'activated' : 'rejected', pointer, confirmed: false };
  }
  return { outcome: judgeActivation({ changes, target, pointer }), pointer, confirmed: true };
}
