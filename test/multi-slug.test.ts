// 多段 slug 的样本仓(0.2.0):validate、两个频道的 build、页面间的 ref: 互引与导航引用、灌入本地 D1 后按 (类型, slug) 读回;
// 同类型重复的多段 slug 与两个类型算出同一路径都被拒。样本由合法仓派生,加两个 slug 为两段式的 docs.page。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BundleRows, elements, readPage, readRows } from './bundle-helpers.ts';
import { DATABASE, type FakeCloudflare, openFake, publishArgs, run } from './cloudflare-fake.ts';
import { type RepoEditor, build, cleanup, findIssue, mdx, validate, variant } from './repo-fixture.ts';

type Json = Record<string, unknown>;

const AUTH_DIR = 'content/docs/api/authentication';
const ERRORS_DIR = 'content/docs/api/errors';

function docsItem(id: string, slug: string): Json {
  return {
    schemaVersion: 1,
    type: 'docs.page',
    id,
    slug,
    stage: 'published',
    workflow: [
      { stage: 'draft', by: 'author', at: '2026-01-01T00:00:00Z' },
      { stage: 'published', by: 'editor', at: '2026-01-03T00:00:00Z' },
    ],
    refs: [{ rel: 'related', target: 'docs.page:quick-start' }],
    data: { kind: 'reference' },
  };
}

/** 给合法仓加两个多段 slug 的 docs.page:互相 ref: 引用,并引用单段的 quick-start;导航也引用它们。 */
function addMultiSlugDocs(repo: RepoEditor): void {
  repo.writeJson(`${AUTH_DIR}/item.json`, docsItem('api-authentication', 'api/authentication'));
  repo.write(
    `${AUTH_DIR}/en.mdx`,
    mdx(
      'Authentication',
      'How requests are authenticated.',
      '## Tokens\n\nSee [errors](ref:docs.page:api-errors) and the [quick start](ref:docs.page:quick-start).\n',
    ),
  );
  repo.writeJson(`${ERRORS_DIR}/item.json`, docsItem('api-errors', 'api/errors'));
  repo.write(
    `${ERRORS_DIR}/en.mdx`,
    mdx('Errors', 'Error codes.', '## Codes\n\nRead [authentication](ref:docs.page:api-authentication) first.\n'),
  );
  repo.editJson('navigation.json', (navigation) => {
    const groups = navigation['groups'] as { pages: string[] }[];
    groups[0]?.pages.push('docs.page:api-authentication', 'docs.page:api-errors');
  });
}

let fake: FakeCloudflare;
afterAll(async () => {
  await fake.dispose();
  cleanup();
});
beforeAll(async () => {
  fake = await openFake();
});

describe('含多段 slug 的样本仓', () => {
  const repo = variant(addMultiSlugDocs);
  const built: Record<string, { out: string; rows: BundleRows }> = {};

  it('validate 通过,没有错误', async () => {
    const result = await validate('多段 slug 的样本仓 → validate', repo.dir);
    expect(result.errors).toEqual([]);
    // 合法仓本来就有的一份过期译文;新加的单元没有带来警告。
    expect(result.warnings.map((issue) => issue.file)).toEqual(['content/events/spring-update/fr.mdx']);
    expect(result.code).toBe(0);
  });

  it.each(['production', 'preview'])('build %s 成功', async (channel) => {
    const result = await build(`多段 slug 的样本仓 → build ${channel}`, repo.dir, { channel });
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
    built[channel] = { out: result.out, rows: readRows(result.out) };
  });

  it.each(['production', 'preview'])('%s:链接解析出的站内路径含原样的多段 slug', (channel) => {
    const target = built[channel];
    if (target === undefined) throw new Error('上一步的构建没有产出');
    const hrefs = (id: string): string[] =>
      elements(
        readPage(target.out, target.rows, 'docs.page', id, 'en')?.body ?? { type: 'root', children: [] },
        'a',
      ).map((anchor) => anchor.properties.href);
    expect(hrefs('api-authentication')).toEqual(['/en/docs/api/errors', '/en/docs/quick-start']);
    expect(hrefs('api-errors')).toEqual(['/en/docs/api/authentication']);
    const slugs = Object.fromEntries(
      target.rows.entries.filter((row) => row.type === 'docs.page').map((row) => [row.id, row.slug]),
    );
    expect(slugs).toEqual({
      'api-authentication': 'api/authentication',
      'api-errors': 'api/errors',
      'quick-start': 'quick-start',
    });
    // 导航原样保留引用;引用边记下页面间的互引。
    const pages = target.rows.nav.flatMap((row) => row.tree.flatMap((group) => group.pages));
    expect(pages).toEqual(expect.arrayContaining(['docs.page:api-authentication', 'docs.page:api-errors']));
    const edges = target.rows.links
      .filter((row) => row.source_type === 'docs.page' && row.source_id === 'api-errors')
      .map((row) => `${row.source_locale || '(语言无关)'} ${row.rel} ${row.target_type}:${row.target_key}`);
    expect(edges.sort()).toEqual([
      '(语言无关) related docs.page:quick-start',
      'en mentions docs.page:api-authentication',
    ]);
  });

  it('灌入本地 D1 后按 (类型, slug) 读回,slug 与输入一致', async () => {
    const target = built['production'];
    if (target === undefined) throw new Error('上一步的构建没有产出');
    const published = await run('多段 slug 的版本包 → publish', fake, publishArgs(target.out));
    expect(published.code).toBe(0);
    for (const [id, slug] of [
      ['api-authentication', 'api/authentication'],
      ['api-errors', 'api/errors'],
    ] as const) {
      const row = await fake.db.first<{ id: string; slug: string; title: string }>(
        `SELECT e.id, e.slug, l.title FROM entries AS e
         JOIN channel_pointers AS p ON p.current_release = e.release_id
         JOIN entry_locales AS l USING (release_id, type, id)
         WHERE p.source = 'example' AND p.channel = 'production' AND e.type = ?1 AND e.slug = ?2 AND l.locale = 'en'`,
        'docs.page',
        slug,
      );
      expect(row).toMatchObject({ id, slug });
    }
    expect(fake.requests.every((request) => request.database === undefined || request.database === DATABASE)).toBe(
      true,
    );
  });
});

describe('被拒的情形', () => {
  it('同一类型内重复的多段 slug:validate 退出 1 并指出后一个单元', async () => {
    const repo = variant((edit) => {
      addMultiSlugDocs(edit);
      edit.editJson(`${ERRORS_DIR}/item.json`, (item) => void (item['slug'] = 'api/authentication'));
    });
    const result = await validate('重复的多段 slug → validate', repo.dir);
    expect(result.code).toBe(1);
    const issue = findIssue(result.errors, { file: `${ERRORS_DIR}/item.json`, at: 'slug' });
    expect(issue?.message).toContain('api/authentication');
    expect(issue?.message).toContain(`${AUTH_DIR}/item.json`);
  });

  it('两个类型算出同一路径(多段 slug 与另一类型的 urlPattern 巧合):validate 与 build 都退出 1', async () => {
    // wiki.guide 的 urlPattern 把 api 放在语言之后、slug 放在后面:/en/docs/api/authentication 与 docs.page 的
    // api/authentication 算出同一路径。
    const repo = variant((edit) => {
      addMultiSlugDocs(edit);
      edit.editJson('site.json', (site) => {
        (site['types'] as Json)['wiki.guide'] = { urlPattern: '/{locale}/docs/api/{slug}' };
      });
      edit.editJson('content/guides/getting-started/item.json', (item) => void (item['slug'] = 'authentication'));
    });
    const result = await validate('两个类型同一路径 → validate', repo.dir);
    expect(result.code).toBe(1);
    const collisions = result.errors.filter((issue) => issue.message.includes('页面路径 /en/docs/api/authentication'));
    // 两个频道各报一次。
    expect(collisions.map((issue) => issue.message.slice(0, issue.message.indexOf(':')))).toEqual([
      '频道 preview',
      '频道 production',
    ]);
    const built = await build('两个类型同一路径 → build production', repo.dir);
    expect(built.code).toBe(1);
    expect(built.errors.some((issue) => issue.message.includes('页面路径 /en/docs/api/authentication'))).toBe(true);
  });

  it('single 类型的 item.json 带 / 的 slug:validate 退出 1', async () => {
    const repo = variant((edit) =>
      edit.editJson('content/guides/getting-started/item.json', (item) => void (item['slug'] = 'getting/started')),
    );
    const result = await validate('single 类型带 / → validate', repo.dir);
    expect(result.code).toBe(1);
    expect(findIssue(result.errors, { file: 'content/guides/getting-started/item.json', at: 'slug' })).toBeDefined();
  });
});
