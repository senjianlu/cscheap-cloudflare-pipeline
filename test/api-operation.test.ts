// 同步类型 api.operation(0.2.0):不经管线发布的接口参考页。正文 ref:、信封 refs 与导航都可以引用它;只校验格式(软引用),
// 编译后 AST 里原样保留 ref: 链接,并记引用边;目标是否存在不由管线判断。
import { afterAll, describe, expect, it } from 'vitest';
import { GLOBAL_REF_PATTERN, SYNC_TYPE_KEYS, TYPE_REGISTRY, parseGlobalRef } from '../contract/index.ts';
import { elements, readPage, readRows } from './bundle-helpers.ts';
import { BODY_FIRST_LINE, type RepoEditor, build, cleanup, findIssue, mdx, validate, variant } from './repo-fixture.ts';

afterAll(cleanup);

const GUIDE = 'content/guides/getting-started';
const NAV = 'navigation.json';

/** 正文、信封 refs 与导航各引用一个(彼此不同的)操作标识;这些标识在仓里都不存在,也不需要存在。 */
function addOperationRefs(
  repo: RepoEditor,
  ids = { body: 'listMarkets', refs: 'markets.get_v2', nav: 'Auth-Token' },
): void {
  repo.write(
    `${GUIDE}/en.mdx`,
    mdx(
      'Getting started',
      'The first steps.',
      `See [List markets](ref:api.operation:${ids.body}) and [Example Market](ref:wiki.site:example-market).\n\n` +
        `<EntityCard ref="api.operation:${ids.body}" />\n`,
    ),
  );
  repo.editJson(`${GUIDE}/item.json`, (item) => {
    (item['refs'] as unknown[]).push({ rel: 'related', target: `api.operation:${ids.refs}` });
  });
  repo.editJson(NAV, (navigation) => {
    (navigation['groups'] as { pages: string[] }[])[0]?.pages.push(`api.operation:${ids.nav}`);
  });
}

describe('注册表', () => {
  it('api.operation 是无正文的同步类型,引用键为操作标识的格式', () => {
    expect(SYNC_TYPE_KEYS).toContain('api.operation');
    expect(TYPE_REGISTRY['api.operation']).toMatchObject({ source: 'sync', body: 'none' });
    for (const key of ['listMarkets', 'markets.get_v2', 'Auth-Token', 'a', 'x'.repeat(128)]) {
      expect(GLOBAL_REF_PATTERN.test(`api.operation:${key}`)).toBe(true);
      expect(parseGlobalRef(`api.operation:${key}`)).toEqual({ type: 'api.operation', key });
    }
    for (const key of ['', 'list markets', 'list/markets', 'a:b', 'x'.repeat(129), 'é']) {
      expect(GLOBAL_REF_PATTERN.test(`api.operation:${key}`)).toBe(false);
    }
  });
});

describe('合法引用', () => {
  const repo = variant((edit) => addOperationRefs(edit));

  it('validate 通过:目标不需要存在', async () => {
    const result = await validate('api.operation 引用 → validate', repo.dir);
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
  });

  it('build:AST 里原样保留 ref: 链接,links 有对应的引用边,导航原样保留', async () => {
    const built = await build('api.operation 引用 → build production', repo.dir);
    expect(built.errors).toEqual([]);
    expect(built.code).toBe(0);
    const rows = readRows(built.out);
    const page = readPage(built.out, rows, 'wiki.guide', 'getting-started', 'en');
    const body = page?.body ?? { type: 'root', children: [] };
    expect(elements(body, 'a').map((anchor) => anchor.properties.href)).toEqual([
      'ref:api.operation:listMarkets',
      '/en/sites/example-market',
    ]);
    const cards = JSON.stringify(body).match(/"ref":"api\.operation:[^"]*"/g);
    expect(cards).toEqual(['"ref":"api.operation:listMarkets"']);

    const edges = rows.links
      .filter((row) => row.target_type === 'api.operation')
      .map(
        (row) =>
          `${row.source_type}:${row.source_id} ${row.source_locale || '(语言无关)'} ${row.rel} ${row.target_key}`,
      );
    expect(edges.sort()).toEqual([
      'wiki.guide:getting-started (语言无关) related markets.get_v2',
      'wiki.guide:getting-started en mentions listMarkets',
    ]);
    // 导航里指向同步类型的条目不参与频道过滤,原样进每种语言的导航行。
    for (const row of rows.nav) {
      expect(row.tree.flatMap((group) => group.pages)).toContain('api.operation:Auth-Token');
    }
  });
});

describe('格式非法的标识被拒', () => {
  it('正文里的 ref:api.operation:<非法标识>', async () => {
    const repo = variant((edit) =>
      edit.write(`${GUIDE}/en.mdx`, mdx('Getting started', 'The first steps.', 'See [it](ref:api.operation:a/b).\n')),
    );
    const result = await validate('正文里非法的操作标识 → validate', repo.dir);
    expect(result.code).toBe(1);
    const issue = findIssue(result.errors, { file: `${GUIDE}/en.mdx`, at: `行 ${BODY_FIRST_LINE}` });
    expect(issue?.message).toContain('实体引用不合法');
  });

  it('信封 refs 里的 api.operation:<非法标识>', async () => {
    const repo = variant((edit) =>
      edit.editJson(`${GUIDE}/item.json`, (item) => {
        (item['refs'] as unknown[]).push({ rel: 'related', target: 'api.operation:list markets' });
      }),
    );
    const result = await validate('信封里非法的操作标识 → validate', repo.dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: `${GUIDE}/item.json`, at: 'refs.3.target' })).toBeDefined();
  });

  it('导航里的 api.operation:(空标识)', async () => {
    const repo = variant((edit) =>
      edit.editJson(NAV, (navigation) => {
        (navigation['groups'] as { pages: string[] }[])[0]?.pages.push('api.operation:');
      }),
    );
    const result = await validate('导航里非法的操作标识 → validate', repo.dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: NAV, at: 'groups.0.pages.3' })).toBeDefined();
  });
});
