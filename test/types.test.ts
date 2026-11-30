// TC-03:类型注册表与各类型 data 的单测。
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  EVENT_KINDS,
  GIT_TYPE_KEYS,
  GLOBAL_REF_PATTERN,
  GUIDE_KINDS,
  GlobalRef,
  type Item,
  type ItemOf,
  SYNC_TYPE_KEYS,
  TYPE_REGISTRY,
  assetFieldsOf,
  bodyModeOf,
  parseAssetSource,
  parseGlobalRef,
  toEntryRow,
} from '../contract/index.ts';
import { TYPE_CASES } from './fixtures/cases.ts';
import { validItem, withValue } from './fixtures/samples.ts';
import { contextualSchema, contract, expectAccepted, expectCase, expectRejectedAt } from './helpers.ts';

describe('类型:正反例', () => {
  it.each(TYPE_CASES.map((testCase) => [testCase.name, testCase] as const))('%s', (_, testCase) => {
    expectCase(contextualSchema(testCase.schema), testCase);
  });
});

describe('注册表', () => {
  it('登记了方案列出的类型、来源与正文模式', () => {
    const summary = Object.fromEntries(
      Object.entries(TYPE_REGISTRY).map(([key, def]) => [key, `${def.source}/${def.body}`]),
    );
    expect(summary).toEqual({
      'blog.post': 'git/required',
      'wiki.site': 'git/optional',
      'wiki.event': 'git/required',
      'wiki.guide': 'git/required',
      'docs.page': 'git/required',
      'docs.api': 'git/generated',
      item: 'sync/none',
      'api.operation': 'sync/none',
    });
    expect(GIT_TYPE_KEYS).toHaveLength(6);
    expect(SYNC_TYPE_KEYS).toEqual(['item', 'api.operation']);
    expect(bodyModeOf('docs.api')).toBe('generated');
  });

  it('只有 blog.post 提升了必填字段', () => {
    expect(TYPE_REGISTRY['blog.post'].promote).toEqual(['authors', 'seo.ogImage']);
    for (const key of GIT_TYPE_KEYS.filter((type) => type !== 'blog.post')) {
      expect(TYPE_REGISTRY[key].promote).toEqual([]);
    }
  });

  it('未启用的类型不能取 schema,也不被联合接受', () => {
    expect(() => contract.itemOf('item' as never)).toThrowError(/未在 site.types 中启用/);
  });
});

describe('静态类型与 schema 一致(由 tsc 判定)', () => {
  it('提升必填的字段在类型里也是必填', () => {
    expectTypeOf<ItemOf<'blog.post'>['authors']>().toEqualTypeOf<string[]>();
    expectTypeOf<ItemOf<'blog.post'>['seo']['ogImage']>().toEqualTypeOf<string>();
    expectTypeOf<ItemOf<'blog.post'>['seo']['canonical']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<ItemOf<'wiki.guide'>['authors']>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<NonNullable<ItemOf<'wiki.guide'>['seo']>['ogImage']>().toEqualTypeOf<string | undefined>();
  });

  it('data 的类型随类型键变化', () => {
    expectTypeOf<ItemOf<'wiki.site'>['data']['url']>().toEqualTypeOf<string>();
    expectTypeOf<ItemOf<'docs.page'>['data']['kind']>().toEqualTypeOf<
      'tutorial' | 'how-to' | 'reference' | 'explanation'
    >();
    expectTypeOf<ItemOf<'docs.api'>['data']['operationId']>().toEqualTypeOf<string>();
    expectTypeOf<Item['type']>().toEqualTypeOf<
      'blog.post' | 'wiki.site' | 'wiki.event' | 'wiki.guide' | 'docs.page' | 'docs.api'
    >();
  });

  it('解析结果在运行时与静态类型相符', () => {
    const post = contract.itemOf('blog.post').parse(validItem('blog.post'));
    expect(post.authors).toEqual(['alice']);
    expect(post.seo.ogImage).toBe('og.png');
    const guide = contract.itemOf('wiki.guide').parse(validItem('wiki.guide'));
    expect(guide.authors).toBeUndefined();
    expect(guide.data.guideKind).toBe('glossary');
  });
});

describe('各类型字段的同字段正反值', () => {
  it.each([
    ['https://example.com/', true],
    ['http://example.com/path?q=1', true],
    ['javascript:alert(1)', false],
    ['data:text/html,x', false],
    ['//example.com/', false],
    ['https://user:secret@example.com/', false],
    ['/relative', false],
  ])('wiki.site 的 url %s → %s', (url, ok) => {
    const item = withValue(validItem('wiki.site'), ['data', 'url'], url);
    if (ok) expectAccepted(contract.item, item);
    else expectRejectedAt(contract.item, item, ['data', 'url']);
  });

  it.each([
    ['2026-01-01', true],
    ['2026-02-29', false],
    ['2026-1-1', false],
    ['2026-01-01T00:00:00Z', false],
  ])('wiki.event 的 startDate %s → %s', (date, ok) => {
    const item = withValue(validItem('wiki.event'), ['data', 'startDate'], date);
    if (ok) expectAccepted(contract.item, item);
    else expectRejectedAt(contract.item, item, ['data', 'startDate']);
  });

  it('blog.post 的 heroImage:相对路径与白名单域名通过,穿越与非白名单域名被拒', () => {
    const withHero = (value: string) => withValue(validItem('blog.post'), ['data', 'heroImage'], value);
    expectAccepted(contract.item, withHero('images/hero.webp'));
    expectAccepted(contract.item, withHero('https://cdn.example.com/hero.webp'));
    expectRejectedAt(contract.item, withHero('../hero.webp'), ['data', 'heroImage']);
    expectRejectedAt(contract.item, withHero('https://other.example.org/hero.webp'), ['data', 'heroImage']);
  });

  it.each(EVENT_KINDS)('wiki.event 的 eventKind 接受枚举内的取值 %s', (kind) => {
    expectAccepted(contract.item, withValue(validItem('wiki.event'), ['data', 'eventKind'], kind));
  });

  it.each(['case-release', 'market-rule', 'Update', 'updates', ''])(
    'wiki.event 的 eventKind 拒绝枚举外的取值 %j',
    (kind) => {
      expectRejectedAt(contract.item, withValue(validItem('wiki.event'), ['data', 'eventKind'], kind), [
        'data',
        'eventKind',
      ]);
    },
  );

  it.each(GUIDE_KINDS)('wiki.guide 的 guideKind 接受枚举内的取值 %s', (kind) => {
    expectAccepted(contract.item, withValue(validItem('wiki.guide'), ['data', 'guideKind'], kind));
  });

  it.each(['faq', 'how-to', 'Guide', ''])('wiki.guide 的 guideKind 拒绝枚举外的取值 %j', (kind) => {
    expectRejectedAt(contract.item, withValue(validItem('wiki.guide'), ['data', 'guideKind'], kind), [
      'data',
      'guideKind',
    ]);
  });

  it('枚举的取值与方案一致', () => {
    expect(EVENT_KINDS).toEqual(['update', 'release', 'operation', 'tournament', 'rule-change', 'other']);
    expect(GUIDE_KINDS).toEqual(['guide', 'glossary', 'explainer']);
  });
});

describe('资源来源的三种写法', () => {
  // 资源字段:信封的 icon、seo.ogImage,以及类型在 data 里登记的 heroImage、logo。
  const fields: [string, (source: string) => unknown, (string | number)[]][] = [
    [
      'icon.image',
      (source) => withValue(validItem('blog.post'), ['icon'], { image: source, width: 16, height: 16 }),
      ['icon', 'image'],
    ],
    ['seo.ogImage', (source) => withValue(validItem('blog.post'), ['seo', 'ogImage'], source), ['seo', 'ogImage']],
    [
      'data.heroImage',
      (source) => withValue(validItem('blog.post'), ['data', 'heroImage'], source),
      ['data', 'heroImage'],
    ],
    ['data.logo', (source) => withValue(validItem('wiki.site'), ['data', 'logo'], source), ['data', 'logo']],
  ];
  const accepted = [
    './logo.png',
    'logo.png',
    'images/logo.png',
    './images/logo.png',
    '/assets/logo.png',
    '/assets/brand/logo.png',
    'https://cdn.example.com/logo.png',
  ];
  const rejected = [
    '../logo.png',
    './../logo.png',
    'images/../../logo.png',
    '/assets/../logo.png',
    '/logo.png',
    '/other/logo.png',
    '/assets/',
    './',
    '././logo.png',
    'https://other.example.org/logo.png',
    'http://cdn.example.com/logo.png',
    '',
  ];

  describe.each(fields)('%s', (_, make, path) => {
    it.each(accepted)('接受 %s', (source) => {
      expectAccepted(contract.item, make(source));
    });
    it.each(rejected)('拒绝 %j', (source) => {
      expectRejectedAt(contract.item, make(source), path);
    });
  });

  it('拆分资源来源:区分单元相对、仓级与绝对地址', () => {
    expect(parseAssetSource('./images/logo.png')).toEqual({ kind: 'unit', path: 'images/logo.png' });
    expect(parseAssetSource('images/logo.png')).toEqual({ kind: 'unit', path: 'images/logo.png' });
    expect(parseAssetSource('/assets/brand/logo.png')).toEqual({ kind: 'repo', path: 'brand/logo.png' });
    expect(parseAssetSource('https://cdn.example.com/logo.png')).toEqual({
      kind: 'absolute',
      url: 'https://cdn.example.com/logo.png',
    });
    for (const source of ['../logo.png', '/logo.png', '/assets/../x.png', '']) {
      expect(parseAssetSource(source)).toBeUndefined();
    }
  });

  it('注册表为类型登记 data 里的资源字段', () => {
    expect(Object.fromEntries(GIT_TYPE_KEYS.map((key) => [key, assetFieldsOf(key)]))).toEqual({
      'blog.post': ['heroImage'],
      'wiki.site': ['logo'],
      'wiki.event': [],
      'wiki.guide': [],
      'docs.page': [],
      'docs.api': [],
    });
  });

  it('发布行:登记的资源字段经资源定稿换成引用,绝对地址原样保留', () => {
    const resolve = (source: string): string =>
      `/assets/${'a'.repeat(64)}/${source.slice(source.lastIndexOf('/') + 1)}`;
    const post = contract.item.parse(withValue(validItem('blog.post'), ['data'], { heroImage: './hero.png' }));
    expect(toEntryRow('b'.repeat(64), post, resolve).data).toEqual({ heroImage: `/assets/${'a'.repeat(64)}/hero.png` });
    expect(() => toEntryRow('b'.repeat(64), post)).toThrowError(/资源定稿/);
    const site = contract.item.parse(
      withValue(validItem('wiki.site'), ['data', 'logo'], 'https://cdn.example.com/logo.png'),
    );
    expect(toEntryRow('b'.repeat(64), site, resolve).data['logo']).toBe('https://cdn.example.com/logo.png');
  });
});

describe('全局引用', () => {
  it.each([
    'blog.post:sample',
    'wiki.site:example-market',
    'docs.api:list_markets.v2',
    'item:skins/Example-Item_1',
    'item:skins/Example%20Item%7C1',
  ])('%s 合法', (ref) => {
    expect(GlobalRef.safeParse(ref).success).toBe(true);
    expect(parseGlobalRef(ref)).toBeDefined();
  });

  it.each([
    'sample',
    'blog.video:sample',
    'blog.post:',
    'blog.post:Sample',
    'blog.post:../x',
    'item:Example',
    'item:skins/',
    'item:skins/a b',
    'item:skins/a%2',
    ' blog.post:sample',
  ])('%s 非法', (ref) => {
    expect(GLOBAL_REF_PATTERN.test(ref)).toBe(false);
    expect(parseGlobalRef(ref)).toBeUndefined();
  });

  it('拆分出类型与键', () => {
    expect(parseGlobalRef('item:skins/Example-Item_1')).toEqual({ type: 'item', key: 'skins/Example-Item_1' });
    expect(parseGlobalRef('docs.page:sample')).toEqual({ type: 'docs.page', key: 'sample' });
  });
});
