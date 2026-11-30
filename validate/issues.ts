// 校验与编译共用的问题清单:每条带文件相对路径、定位(字段路径或行号)与原因。
export type Severity = 'error' | 'warning';

export interface Issue {
  readonly severity: Severity;
  /** 相对内容仓根的路径,用 `/` 分隔。 */
  readonly file: string;
  /** 字段路径(如 `data.eventKind`)或行号(如 `行 12`);没有更细的定位时为空串。 */
  readonly at: string;
  readonly message: string;
}

export class Issues {
  readonly list: Issue[] = [];

  error(file: string, at: string, message: string): void {
    this.list.push({ severity: 'error', file, at, message });
  }

  warning(file: string, at: string, message: string): void {
    this.list.push({ severity: 'warning', file, at, message });
  }

  add(issues: readonly Issue[]): void {
    this.list.push(...issues);
  }

  get hasErrors(): boolean {
    return this.list.some((issue) => issue.severity === 'error');
  }
}

/** Zod 的字段路径 → 点分写法。 */
export function fieldPath(path: readonly PropertyKey[]): string {
  return path.map((key) => String(key)).join('.');
}

export function lineAt(line: number): string {
  return `行 ${line}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 定位的比较:数字段按数值比(行 8 排在行 10 之前,groups.2 排在 groups.10 之前),其余按码位。 */
function compareAt(a: string, b: string): number {
  const left = a.split(/(\d+)/);
  const right = b.split(/(\d+)/);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index] ?? '';
    const y = right[index] ?? '';
    const order = index % 2 === 1 ? Number(x) - Number(y) || compareText(x, y) : compareText(x, y);
    if (order !== 0) return order;
  }
  return 0;
}

/** 稳定的输出顺序:先按文件,再按定位与原因;错误排在同一位置的警告之前。 */
export function sortIssues(issues: readonly Issue[]): Issue[] {
  return [...issues].sort(
    (a, b) =>
      compareText(a.file, b.file) ||
      compareAt(a.at, b.at) ||
      compareText(a.severity, b.severity) ||
      compareText(a.message, b.message),
  );
}

const LABELS: Record<Severity, string> = { error: '错误', warning: '警告' };

/** 文本模式的一行:`错误 <文件> [<定位>] <原因>`。 */
export function formatIssue(issue: Issue): string {
  return `${LABELS[issue.severity]} ${issue.file} [${issue.at}] ${issue.message}`;
}

export function countIssues(issues: readonly Issue[]): { errors: number; warnings: number } {
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  return { errors, warnings: issues.length - errors };
}
