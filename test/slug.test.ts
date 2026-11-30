// 多段 slug 的契约(0.2.0):类型注册表按类型开启;`multi` 类型的 slug 可用 / 分段,`single` 类型不变。
// 同一批样本同时交给带上下文的 Zod schema 与生成的 JSON Schema(Ajv,draft 2020-12),要求结论一致。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  EntryRow,
  GIT_TYPE_KEYS,
  type GitTypeKey,
  MULTI_SLUG_PATTERN,
  SLUG_PATTERN,
  slugSegmentsOf,
} from '../contract/index.ts';
import { validItem } from './fixtures/samples.ts';
import { contract } from './helpers.ts';

const schemaDir = fileURLToPath(new URL('../schemas/', import.meta.url));
const ajv = new Ajv2020({ allErrors: true, strict: true });
const jsonSchemaOf = (type: GitTypeKey) =>
  ajv.compile(JSON.parse(readFileSync(`${schemaDir}${type}.schema.json`, 'utf8')) as object);

const MULTI_VALID = ['a', 'a/b', 'a/b/c', 'api/authentication', 'v2/getting-started/step-1'];
const MULTI_INVALID: [string, string][] = [
  ['空段', 'a//b'],
  ['开头的 /', '/a/b'],
  ['结尾的 /', 'a/b/'],
  ['只有 /', '/'],
  ['. 段', 'a/./b'],
  ['.. 段', 'a/../b'],
  ['开头的 .. 段', '../a'],
  ['大写', 'Api/Authentication'],
  ['段内大写', 'a/B'],
  ['反斜杠', 'a\\b'],
  ['空串', ''],
  ['段首短横线', 'a/-b'],
  ['空白', 'a/ b'],
];

describe('注册表的 slugSegments', () => {
  it('首批只有 docs.page 为 multi,其余 Git 类型缺省为 single', () => {
    const summary = Object.fromEntries(GIT_TYPE_KEYS.map((type) => [type, slugSegmentsOf(type)]));
    expect(summary).toEqual({
      'blog.post': 'single',
      'wiki.site': 'single',
      'wiki.event': 'single',
      'wiki.guide': 'single',
      'docs.page': 'multi',
      'docs.api': 'single',
    });
  });

  it('多段的格式:每段同单段;单段的正则不变', () => {
    expect(SLUG_PATTERN.source).toBe('^[a-z0-9]+(-[a-z0-9]+)*$');
    for (const value of MULTI_VALID) {
      for (const segment of value.split('/')) expect(SLUG_PATTERN.test(segment)).toBe(true);
      expect(MULTI_SLUG_PATTERN.test(value)).toBe(true);
    }
  });
});

function verdicts(type: GitTypeKey, slug: string): { zod: boolean; jsonSchema: boolean } {
  const item = { ...validItem(type), slug };
  return { zod: contract.itemOf(type).safeParse(item).success, jsonSchema: jsonSchemaOf(type)(item) };
}

describe('docs.page(multi)', () => {
  it.each(MULTI_VALID)('合法:%s(Zod 与 JSON Schema 都接受)', (slug) => {
    expect(verdicts('docs.page', slug)).toEqual({ zod: true, jsonSchema: true });
  });

  it.each(MULTI_INVALID)('非法:%s(Zod 与 JSON Schema 都拒绝)', (_name, slug) => {
    expect(verdicts('docs.page', slug)).toEqual({ zod: false, jsonSchema: false });
  });

  it('被拒时错误指向 slug 字段', () => {
    const result = contract.itemOf('docs.page').safeParse({ ...validItem('docs.page'), slug: 'a//b' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['slug']);
  });
});

describe('single 类型', () => {
  const singles = GIT_TYPE_KEYS.filter((type) => slugSegmentsOf(type) === 'single');

  it.each(singles)('%s:带 / 的 slug 被拒(Zod 与 JSON Schema 一致)', (type) => {
    expect(verdicts(type, 'a/b')).toEqual({ zod: false, jsonSchema: false });
    expect(verdicts(type, 'a/b/c')).toEqual({ zod: false, jsonSchema: false });
  });

  it.each(singles)('%s:单段的 slug 照旧通过', (type) => {
    expect(verdicts(type, 'plain-slug')).toEqual({ zod: true, jsonSchema: true });
  });

  it('判别联合(任一启用类型的 item.json)同样按类型区分', () => {
    expect(contract.item.safeParse({ ...validItem('docs.page'), slug: 'api/authentication' }).success).toBe(true);
    expect(contract.item.safeParse({ ...validItem('wiki.guide'), slug: 'api/authentication' }).success).toBe(false);
  });
});

describe('发布侧 entries.slug', () => {
  it('行 schema 接受单段与多段,拒绝不合格式的值', () => {
    const slug = EntryRow.shape.slug;
    for (const value of ['quick-start', ...MULTI_VALID]) expect(slug.safeParse(value).success).toBe(true);
    for (const [, value] of MULTI_INVALID) expect(slug.safeParse(value).success).toBe(false);
  });
});
