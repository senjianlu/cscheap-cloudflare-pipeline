// 把一份正文的 AST 草稿编译成页对象:解析站内链接、填入定稿后的图片引用与宽高、做代码高亮,
// 再按契约校验、规范序列化、计算摘要并检查体积上限。
import {
  CONTRACT_VERSION,
  ContractError,
  type GitTypeKey,
  PageObject,
  type ParsedAssetSource,
  type TypeKey,
  checkSize,
  serializePageObject,
  sha256Hex,
  utf8Bytes,
} from '../contract/index.ts';
import type { CodeHighlighter } from './highlight.ts';
import type { ParsedBody } from './parse.ts';

export interface PageInput {
  readonly type: GitTypeKey;
  readonly id: string;
  readonly locale: string;
  readonly parsed: ParsedBody;
}

export interface ResolvedImage {
  /** 定稿后的资源引用 `/assets/<sha256>/<文件名>`。 */
  readonly ref: string;
  readonly width?: number;
  readonly height?: number;
}

export interface PageDeps {
  /** 指向 Git 类型的实体引用 → 该语言下的站内路径;解析不了时返回 undefined。 */
  resolveLink(type: TypeKey, key: string): string | undefined;
  /** 仓内资源来源 → 定稿后的引用;解析不了时返回 undefined。 */
  resolveImage(source: ParsedAssetSource): ResolvedImage | undefined;
  readonly highlighter: CodeHighlighter;
}

export interface PageProblem {
  /** 行号或 AST 路径;没有更细的定位时为空串。 */
  readonly at: string;
  readonly message: string;
}

export type PageOutcome =
  | {
      readonly ok: true;
      /** 页对象的规范序列化。 */
      readonly bytes: Uint8Array;
      readonly sha256: string;
    }
  | { readonly ok: false; readonly problems: PageProblem[] };

/** 草稿在这里被原地填写,所以同一份草稿只能编译一次。 */
export async function compilePage(input: PageInput, deps: PageDeps): Promise<PageOutcome> {
  const { parsed } = input;
  const problems: PageProblem[] = [];

  for (const link of parsed.links) {
    const href = deps.resolveLink(link.type, link.key);
    if (href === undefined) problems.push({ at: '', message: `实体引用无法解析:${link.type}:${link.key}` });
    else link.node.properties.href = href;
  }
  for (const image of parsed.images) {
    const resolved = deps.resolveImage(image.source);
    if (resolved === undefined) {
      problems.push({ at: `行 ${image.line}`, message: `图片资源无法定稿:${image.node.properties.src}` });
      continue;
    }
    image.node.properties.src = resolved.ref;
    if (resolved.width !== undefined && resolved.height !== undefined) {
      image.node.properties.width = resolved.width;
      image.node.properties.height = resolved.height;
    }
  }
  for (const block of parsed.codes) {
    try {
      const highlighted = await deps.highlighter.highlight(block.code, block.node.lang);
      block.node.colors = highlighted.colors;
      block.node.lines = highlighted.lines;
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      problems.push({ at: '', message: error.message });
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const page = PageObject.safeParse({
    schemaVersion: CONTRACT_VERSION,
    type: input.type,
    id: input.id,
    locale: input.locale,
    body: parsed.root,
    toc: parsed.toc,
    structuredData: parsed.structuredData,
  });
  if (!page.success) {
    return {
      ok: false,
      problems: page.error.issues.map((issue) => ({
        at: issue.path.join('.'),
        message: `编译产物不符合契约的 AST:${issue.message}`,
      })),
    };
  }
  const bytes = utf8Bytes(serializePageObject(page.data));
  const size = checkSize('page', bytes);
  if (!size.ok) {
    return {
      ok: false,
      problems: [{ at: '', message: `编译后的页对象超过体积上限(${size.size} > ${size.limit} 字节)` }],
    };
  }
  return { ok: true, bytes, sha256: await sha256Hex(bytes) };
}
