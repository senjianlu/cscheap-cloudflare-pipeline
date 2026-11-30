// 资源定稿:svg 只检查不改写(含禁用内容即拒绝),其余字节原样;随后经契约的 finalizeAsset 得到最终摘要与路径。
import { imageSize } from 'image-size';
import { ContractError, type FinalizedAsset, finalizeAsset } from '../contract/index.ts';

/**
 * svg 的四种禁用内容(指向外部的引用有 href、url(…) 与样式里的 @import 三种写法)。
 * 检查是字符串级的,只覆盖这四种情形,不承诺拦住所有危险内容:内容来源可信,检查只防误用,不防刻意构造的绕过。
 */
export const SVG_REJECTIONS: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /<script/i, reason: 'svg 含 <script>' },
  { pattern: /\son[a-z]+\s*=/i, reason: 'svg 含事件属性(on…=)' },
  { pattern: /<foreignObject/i, reason: 'svg 含 <foreignObject>' },
  { pattern: /\bhref\s*=\s*["']?\s*(?!#)[^"'\s>]/i, reason: 'svg 含指向外部的引用(href 不是 # 开头的内部引用)' },
  // 同一种情形的另一种写法:样式与表现属性(fill、stroke、filter、mask、clip-path、style 等)里的 url(…)。
  {
    pattern: /url\(\s*["']?\s*(?!#)[^"')\s]/i,
    reason: 'svg 含指向外部的引用(url(…) 不是 # 开头的内部引用)',
  },
];

// CSS 的 @import 总是引入另一份样式表,不论写成 url(…) 还是直接写带引号的地址。
// 只在样式上下文里找:<style>…</style> 块的内容与 style="…" 属性的值;图里的文字(<text>、<title>、<desc> 等)不算。
const STYLE_CONTEXTS = [/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi];
const IMPORT_REASON = 'svg 含指向外部的引用(样式里的 @import)';

function importsStylesheet(text: string): boolean {
  return STYLE_CONTEXTS.some((context) =>
    [...text.matchAll(context)].some((match) => /@import/i.test(match[1] ?? match[2] ?? '')),
  );
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** 返回拒绝原因;通过时返回 undefined。 */
export function svgRejection(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return 'svg 不是合法的 UTF-8 文本';
  }
  const reason = SVG_REJECTIONS.find((check) => check.pattern.test(text))?.reason;
  return reason ?? (importsStylesheet(text) ? IMPORT_REASON : undefined);
}

export type AssetOutcome =
  { readonly ok: true; readonly asset: FinalizedAsset } | { readonly ok: false; readonly message: string };

/** 定稿一个仓内资源。`name` 是文件名(不含目录)。 */
export async function finalizeContentAsset(name: string, bytes: Uint8Array): Promise<AssetOutcome> {
  try {
    const asset = await finalizeAsset({ name, bytes }, (input, { mime }) => {
      if (mime === 'image/svg+xml') {
        const reason = svgRejection(input);
        if (reason !== undefined) throw new ContractError('svg_rejected', reason);
      }
      return input;
    });
    return { ok: true, asset };
  } catch (error) {
    if (error instanceof ContractError) return { ok: false, message: error.message };
    throw error;
  }
}

const BITMAP_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/vnd.microsoft.icon'];

export type BitmapSize =
  | { readonly kind: 'bitmap'; readonly width: number; readonly height: number }
  | { readonly kind: 'not-bitmap' }
  | { readonly kind: 'unreadable' };

/** 读出位图的宽高(只读文件头,不解码像素)。svg 等非位图没有宽高。 */
export function bitmapSize(asset: Pick<FinalizedAsset, 'mime' | 'bytes'>): BitmapSize {
  if (!BITMAP_MIMES.includes(asset.mime)) return { kind: 'not-bitmap' };
  try {
    const { width, height } = imageSize(asset.bytes);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return { kind: 'unreadable' };
    return { kind: 'bitmap', width, height };
  } catch {
    return { kind: 'unreadable' };
  }
}
