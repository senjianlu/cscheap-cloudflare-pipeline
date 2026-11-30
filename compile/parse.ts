// MDX 正文 → 契约 AST 的草稿。只解析、不执行内容里的任何代码。
//
// 默认拒绝:解析结果里的每一种节点都必须在下面的 HANDLERS 映射表里,组件的每一个属性都必须在组件注册表里;
// 表外的一律报错并给出行号,不会被静默丢弃。草稿里还有三处留给后续步骤填写:
// 指向 Git 类型的 `ref:` 链接(解析为站内路径)、图片地址(换成定稿后的资源引用)、代码块的高亮结果。
import GithubSlugger, { slug } from 'github-slugger';
import type { Blockquote, Code, Heading, Image, Link, List, ListItem, Nodes, Paragraph, Root, Table } from 'mdast';
import type { MdxJsxFlowElement, MdxJsxTextElement } from 'mdast-util-mdx';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import {
  type BodyNode,
  COMPONENT_REGISTRY,
  type CodeBlockNode,
  type ComponentName,
  type ElementNode,
  type ParsedAssetSource,
  REF_HREF_PREFIX,
  type RootNode,
  type StructuredData,
  type Toc,
  type TypeKey,
  isGitType,
  isSafeHref,
  parseAssetSource,
  parseGlobalRef,
} from '../contract/index.ts';

export interface BodyProblem {
  /** 所在文件里的行号(已加上 frontmatter 的行数)。 */
  readonly line: number;
  readonly message: string;
}

export interface BodyRef {
  readonly type: TypeKey;
  readonly key: string;
  readonly line: number;
}

type Anchor = Extract<ElementNode, { tagName: 'a' }>;
type Img = Extract<ElementNode, { tagName: 'img' }>;

export interface ParsedBody {
  /** AST 草稿;编译时在原地填入链接、图片与高亮结果。 */
  readonly root: RootNode;
  readonly toc: Toc;
  readonly structuredData: StructuredData;
  /** 正文里的全部实体引用(链接与 EntityCard),用于硬引用检查与引用边。 */
  readonly refs: BodyRef[];
  /** 待解析为站内路径的链接(目标是 Git 类型)。 */
  readonly links: { readonly node: Anchor; readonly type: TypeKey; readonly key: string }[];
  /** 待换成资源引用的图片。 */
  readonly images: { readonly node: Img; readonly source: ParsedAssetSource; readonly line: number }[];
  /** 待高亮的代码块。 */
  readonly codes: { readonly node: CodeBlockNode; readonly code: string }[];
  readonly problems: BodyProblem[];
}

interface Context extends ParsedBody {
  readonly lineOffset: number;
  readonly slugger: GithubSlugger;
  /** 当前所在标题的 id(搜索用文本按它归组)。 */
  heading: string | undefined;
}

type Handler<N extends Nodes = Nodes> = (node: N, ctx: Context) => BodyNode[];

function lineOf(node: Nodes, ctx: Context): number {
  return (node.position?.start.line ?? 1) + ctx.lineOffset;
}

function fail(node: Nodes, ctx: Context, message: string): BodyNode[] {
  ctx.problems.push({ line: lineOf(node, ctx), message });
  return [];
}

function element(tagName: ElementNode['tagName'], children: BodyNode[], properties?: object): ElementNode {
  return (
    properties === undefined
      ? { type: 'element', tagName, children }
      : { type: 'element', tagName, properties, children }
  ) as ElementNode;
}

function convertAll(nodes: readonly Nodes[], ctx: Context): BodyNode[] {
  return nodes.flatMap((node) => convert(node, ctx));
}

/** 行内内容的纯文本;行内代码加反引号(与既有搜索文本的写法一致)。 */
function plainText(nodes: readonly Nodes[], codeQuote = '`'): string {
  return nodes
    .map((node) => {
      if (node.type === 'text') return node.value;
      if (node.type === 'inlineCode') return `${codeQuote}${node.value}${codeQuote}`;
      if (node.type === 'break') return '\n';
      return 'children' in node ? plainText(node.children, codeQuote) : '';
    })
    .join('');
}

function recordContent(nodes: readonly Nodes[], ctx: Context): void {
  const content = plainText(nodes).trim();
  if (content === '') return;
  ctx.structuredData.contents.push(ctx.heading === undefined ? { content } : { heading: ctx.heading, content });
}

const CODE_LANG = /^[a-z0-9+#-]{1,32}$/;
const CODE_META = /^title="([^"]*)"$/;
const EXTERNAL_LINK = /^(?:https?|mailto):/;

function jsxElement(node: MdxJsxFlowElement | MdxJsxTextElement, ctx: Context): BodyNode[] {
  const name = node.name;
  if (name === null) return fail(node, ctx, '不允许使用片段 <>…</>');
  if (!Object.hasOwn(COMPONENT_REGISTRY, name)) {
    return fail(node, ctx, /^[a-z]/.test(name) ? `不允许原始 HTML:<${name}>` : `未登记的组件:<${name}>`);
  }
  const definition = COMPONENT_REGISTRY[name as ComponentName];
  const allowed = Object.keys(definition.props.shape);
  const props: Record<string, string> = {};
  let ok = true;
  for (const attribute of node.attributes) {
    if (attribute.type !== 'mdxJsxAttribute') {
      fail(node, ctx, `组件 <${name}> 不允许使用展开属性`);
      ok = false;
    } else if (!allowed.includes(attribute.name)) {
      fail(node, ctx, `组件 <${name}> 没有登记属性 ${attribute.name}`);
      ok = false;
    } else if (typeof attribute.value !== 'string') {
      fail(node, ctx, `组件 <${name}> 的属性 ${attribute.name} 必须是字符串字面量`);
      ok = false;
    } else {
      props[attribute.name] = attribute.value;
    }
  }
  if (!ok) return [];
  const parsed = definition.props.safeParse(props);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      fail(node, ctx, `组件 <${name}> 的属性 ${issue.path.join('.')} 不合法:${issue.message}`);
    }
    return [];
  }
  if (!definition.children && node.children.length > 0) return fail(node, ctx, `组件 <${name}> 不得有子节点`);
  if (name === 'EntityCard') {
    const target = parseGlobalRef(props['ref'] ?? '');
    if (target !== undefined) ctx.refs.push({ ...target, line: lineOf(node, ctx) });
  }
  const children = convertAll(node.children, ctx);
  return [{ type: 'component', name, props: parsed.data, children } as BodyNode];
}

/**
 * 映射表:mdast 节点类型 → 契约 AST。覆盖契约白名单内的节点;不在表里的节点类型一律报错。
 * 每个处理函数同时负责拒绝该节点上契约表达不了的写法(如任务列表、代码块的未知附加信息)。
 */
const HANDLERS: { readonly [K in Nodes['type']]?: Handler<Extract<Nodes, { type: K }>> } = {
  text: (node) => [{ type: 'text', value: node.value }],
  paragraph(node: Paragraph, ctx) {
    recordContent(node.children, ctx);
    return [element('p', convertAll(node.children, ctx))];
  },
  heading(node: Heading, ctx) {
    if (node.depth === 1) return fail(node, ctx, '不允许一级标题:页面标题来自 frontmatter 的 title');
    const title = plainText(node.children, '').trim();
    // 文字里没有可用于 id 的字符(如只有标点)时用占位词;同页重复由 slugger 加序号。
    const id = ctx.slugger.slug(slug(title) === '' ? 'section' : title);
    ctx.heading = id;
    ctx.toc.push({ title, url: `#${id}`, depth: node.depth });
    ctx.structuredData.headings.push({ id, content: title });
    return [element(`h${node.depth}`, convertAll(node.children, ctx), { id })];
  },
  thematicBreak: () => [element('hr', [])],
  break: () => [element('br', [])],
  blockquote: (node: Blockquote, ctx) => [element('blockquote', convertAll(node.children, ctx))],
  emphasis: (node, ctx) => [element('em', convertAll(node.children, ctx))],
  strong: (node, ctx) => [element('strong', convertAll(node.children, ctx))],
  delete: (node, ctx) => [element('del', convertAll(node.children, ctx))],
  inlineCode: (node) => [element('code', [{ type: 'text', value: node.value }])],
  list(node: List, ctx) {
    const loose = node.spread === true || node.children.some((item) => item.spread === true);
    const items = node.children.flatMap((item) => listItem(item, loose, ctx));
    if (!node.ordered) return [element('ul', items)];
    const start = node.start ?? 1;
    return [start === 1 ? element('ol', items) : element('ol', items, { start })];
  },
  code(node: Code, ctx) {
    const meta = (node.meta ?? '').trim();
    const title = CODE_META.exec(meta)?.[1];
    if (meta !== '' && title === undefined) {
      return fail(node, ctx, '代码块的附加信息只支持 title="…"');
    }
    const requested = (node.lang ?? '').toLowerCase();
    const lang = CODE_LANG.test(requested) ? requested : 'text';
    const block: CodeBlockNode =
      title === undefined
        ? { type: 'codeBlock', lang, colors: [], lines: [] }
        : { type: 'codeBlock', lang, title, colors: [], lines: [] };
    ctx.codes.push({ node: block, code: node.value });
    return [block];
  },
  link(node: Link, ctx) {
    const properties: Anchor['properties'] =
      node.title === null || node.title === undefined ? { href: node.url } : { href: node.url, title: node.title };
    const anchor = element('a', [], properties) as Anchor;
    if (node.url.startsWith(REF_HREF_PREFIX)) {
      const target = parseGlobalRef(node.url.slice(REF_HREF_PREFIX.length));
      if (target === undefined) return fail(node, ctx, `实体引用不合法:${node.url}`);
      ctx.refs.push({ ...target, line: lineOf(node, ctx) });
      if (isGitType(target.type)) ctx.links.push({ node: anchor, ...target });
    } else if (!node.url.startsWith('#') && !EXTERNAL_LINK.test(node.url)) {
      return fail(node, ctx, '链接只能是 #锚点、https / http / mailto 外链或 ref:<类型>:<键>;不允许裸相对链接');
    } else if (!isSafeHref(node.url)) {
      return fail(node, ctx, `不安全的链接:${node.url}`);
    }
    anchor.children = convertAll(node.children, ctx);
    return [anchor];
  },
  image(node: Image, ctx) {
    const source = parseAssetSource(node.url);
    if (source === undefined) {
      return fail(node, ctx, '图片地址必须是单元内的相对路径或 /assets/ 下的仓级路径,且不含 .. 段');
    }
    if (source.kind === 'absolute') return fail(node, ctx, '正文图片不允许绝对地址,只能引用仓内资源');
    const alt = node.alt ?? '';
    if (alt.trim() === '') return fail(node, ctx, '图片必须有替代文本');
    const properties: Img['properties'] =
      node.title === null || node.title === undefined
        ? { src: node.url, alt }
        : { src: node.url, alt, title: node.title };
    const img = element('img', [], properties) as Img;
    ctx.images.push({ node: img, source, line: lineOf(node, ctx) });
    return [img];
  },
  table(node: Table, ctx) {
    const align = node.align ?? [];
    const row = (cells: Table['children'][number], tagName: 'th' | 'td'): ElementNode =>
      element(
        'tr',
        cells.children.map((cell, index) => {
          recordContent(cell.children, ctx);
          const side = align[index];
          const children = convertAll(cell.children, ctx);
          return side === null || side === undefined
            ? element(tagName, children)
            : element(tagName, children, { align: side });
        }),
      );
    const [head, ...body] = node.children;
    const sections: BodyNode[] = [];
    if (head !== undefined) sections.push(element('thead', [row(head, 'th')]));
    if (body.length > 0) {
      sections.push(
        element(
          'tbody',
          body.map((cells) => row(cells, 'td')),
        ),
      );
    }
    return [element('table', sections)];
  },
  mdxJsxFlowElement: jsxElement,
  mdxJsxTextElement: jsxElement,
};

/** 明确报错的常见情形,给出比「未登记的语法」更具体的原因。 */
const REJECTED: Readonly<Record<string, string>> = {
  html: '不允许原始 HTML',
  mdxjsEsm: '不允许 import / export',
  mdxFlowExpression: '不允许 {表达式}',
  mdxTextExpression: '不允许 {表达式}',
  footnoteDefinition: '不支持脚注',
  footnoteReference: '不支持脚注',
  definition: '不支持引用式链接与图片(请直接写地址)',
  linkReference: '不支持引用式链接与图片(请直接写地址)',
  imageReference: '不支持引用式链接与图片(请直接写地址)',
};

function listItem(node: ListItem, loose: boolean, ctx: Context): BodyNode[] {
  if (node.checked !== null && node.checked !== undefined) return fail(node, ctx, '不支持任务列表');
  if (loose) return [element('li', convertAll(node.children, ctx))];
  // 紧凑列表:段落不单独成 <p>,其行内内容直接放进 <li>。
  const children = node.children.flatMap((child) => {
    if (child.type !== 'paragraph') return convert(child, ctx);
    recordContent(child.children, ctx);
    return convertAll(child.children, ctx);
  });
  return [element('li', children)];
}

function convert(node: Nodes, ctx: Context): BodyNode[] {
  const handler = Object.hasOwn(HANDLERS, node.type) ? (HANDLERS[node.type] as Handler | undefined) : undefined;
  if (handler === undefined) return fail(node, ctx, REJECTED[node.type] ?? `未登记的语法:${node.type}`);
  return handler(node, ctx);
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMdx);

interface SyntaxFailure {
  line?: number | null;
  reason?: string;
  message?: string;
}

/**
 * 解析一份正文。`lineOffset` 是正文之前的行数(frontmatter 占用的行),使问题里的行号对应源文件。
 * 有问题时 `problems` 非空,此时 `root` 不完整,不得继续编译。
 */
export function parseBody(source: string, lineOffset = 0): ParsedBody {
  const ctx: Context = {
    root: { type: 'root', children: [] },
    toc: [],
    structuredData: { headings: [], contents: [] },
    refs: [],
    links: [],
    images: [],
    codes: [],
    problems: [],
    lineOffset,
    slugger: new GithubSlugger(),
    heading: undefined,
  };
  let tree: Root;
  try {
    tree = parser.parse(source);
  } catch (error) {
    // 解析器对不合 MDX 语法的输入抛错(未闭合的标签、HTML 注释、尖括号自动链接、不完整的表达式等)。
    const failure = error as SyntaxFailure;
    ctx.problems.push({
      line: (failure.line ?? 1) + lineOffset,
      message: `MDX 语法错误(原始 HTML、未闭合的标签与表达式都不允许):${failure.reason ?? failure.message ?? '无法解析'}`,
    });
    return ctx;
  }
  for (const child of tree.children) {
    // 根下的行内节点(如独占一行的行内组件)按原样接受,由映射表决定是否合法。
    ctx.root.children.push(...convert(child, ctx));
  }
  return ctx;
}
