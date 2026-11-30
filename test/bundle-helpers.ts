// 读版本包的测试辅助:行文件一律经 contract/bundle.ts 的解析函数读取。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUNDLE_TABLES,
  type BodyNode,
  type BundleRow,
  type BundleTable,
  PageObject,
  type RootNode,
  bundleObjectPath,
  bundleRowsPath,
  parseBundleRows,
} from '../contract/index.ts';
import { readText } from './repo-fixture.ts';

export type BundleRows = { [T in BundleTable]: BundleRow<T>[] };

export function readRows(out: string): BundleRows {
  const rows = {} as BundleRows;
  for (const table of BUNDLE_TABLES) {
    (rows[table] as BundleRow[]) = parseBundleRows(table, readText(out, bundleRowsPath(table)));
  }
  return rows;
}

export function localeRow(
  rows: BundleRows,
  type: string,
  id: string,
  locale: string,
): BundleRow<'entry_locales'> | undefined {
  return rows.entry_locales.find((row) => row.type === type && row.id === id && row.locale === locale);
}

/** 读出某个单元某种语言的页对象(按契约解析);没有正文对象时返回 undefined。 */
export function readPage(
  out: string,
  rows: BundleRows,
  type: string,
  id: string,
  locale: string,
): PageObject | undefined {
  const sha256 = localeRow(rows, type, id, locale)?.object_sha256;
  if (sha256 === null || sha256 === undefined) return undefined;
  return PageObject.parse(JSON.parse(readText(out, bundleObjectPath(sha256))));
}

export function objectExists(out: string, sha256: string): boolean {
  return existsSync(join(out, ...bundleObjectPath(sha256).split('/')));
}

/** 深度优先列出全部节点。 */
export function allNodes(root: RootNode): BodyNode[] {
  const nodes: BodyNode[] = [];
  const visit = (node: BodyNode): void => {
    nodes.push(node);
    if ('children' in node) node.children.forEach(visit);
  };
  root.children.forEach(visit);
  return nodes;
}

type AnyElement = Extract<BodyNode, { type: 'element' }>;
/** 标签名为 T 的元素节点(契约里若干标签共用一种形状,这里取出含 T 的那一种)。 */
type ElementOf<T extends AnyElement['tagName']> = AnyElement extends infer E
  ? E extends { tagName: infer Tag }
    ? T extends Tag
      ? E
      : never
    : never
  : never;

export function elements<T extends AnyElement['tagName']>(root: RootNode, tagName: T): ElementOf<T>[] {
  return allNodes(root).filter((node): node is ElementOf<T> => node.type === 'element' && node.tagName === tagName);
}

export function textOf(node: BodyNode): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(textOf).join('') : '';
}
