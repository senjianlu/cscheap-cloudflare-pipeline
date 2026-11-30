// 代码块的编译期高亮:双主题,产出契约的 `colors`(调色板)+ `lines`(每行若干 [文本, 调色板下标])。
// 高亮结果随 Shiki 的版本变化,所以依赖钉确切版本;确定性只对同一版本的工具成立。
import { type BundledLanguage, bundledLanguages, createHighlighter } from 'shiki';
import { type CodeBlockNode, ContractError, MAX_PALETTE_COLORS } from '../contract/index.ts';

export const LIGHT_THEME = 'github-light';
export const DARK_THEME = 'github-dark';

export type Highlighted = Pick<CodeBlockNode, 'colors' | 'lines'>;

export interface CodeHighlighter {
  /** 未知语言按纯文本处理(整行一个无色片段)。 */
  highlight(code: string, lang: string): Promise<Highlighted>;
}

/** 无色的纯文本:每行一个片段,空行没有片段。 */
export function plainLines(code: string): Highlighted {
  return { colors: [], lines: code.split('\n').map((line) => (line === '' ? [] : [[line, -1]])) };
}

const HEX = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SHORT_HEX = /^#([0-9a-fA-F]{3,4})$/;

/** 统一成 #RRGGBB 或 #RRGGBBAA;不是十六进制颜色时返回 undefined。 */
function normalizeColor(color: string | undefined): string | undefined {
  if (color === undefined) return undefined;
  if (HEX.test(color)) return color;
  const short = SHORT_HEX.exec(color)?.[1];
  return short === undefined ? undefined : `#${[...short].map((digit) => digit + digit).join('')}`;
}

function isBundled(lang: string): lang is BundledLanguage {
  return Object.hasOwn(bundledLanguages, lang);
}

let shared: Promise<CodeHighlighter> | undefined;

/** 进程内共用一个高亮器(加载主题与语法有开销);语言在第一次用到时才加载。 */
export function createCodeHighlighter(): Promise<CodeHighlighter> {
  shared ??= loadHighlighter();
  return shared;
}

async function loadHighlighter(): Promise<CodeHighlighter> {
  const highlighter = await createHighlighter({ themes: [LIGHT_THEME, DARK_THEME], langs: [] });
  return {
    async highlight(code, lang) {
      if (!isBundled(lang)) return plainLines(code);
      if (!highlighter.getLoadedLanguages().includes(lang)) await highlighter.loadLanguage(lang);
      const tokens = highlighter.codeToTokensWithThemes(code, {
        lang,
        themes: { light: LIGHT_THEME, dark: DARK_THEME },
      });
      const colors: Highlighted['colors'] = [];
      const indexes = new Map<string, number>();
      const lines = tokens.map((line) =>
        line.map((token): [string, number] => {
          const light = normalizeColor(token.variants['light']?.color);
          const dark = normalizeColor(token.variants['dark']?.color);
          if (light === undefined || dark === undefined) return [token.content, -1];
          const key = `${light} ${dark}`;
          let index = indexes.get(key);
          if (index === undefined) {
            index = colors.length;
            indexes.set(key, index);
            colors.push({ light, dark });
          }
          return [token.content, index];
        }),
      );
      if (colors.length > MAX_PALETTE_COLORS) {
        throw new ContractError('palette_too_large', `代码块的颜色超过 ${MAX_PALETTE_COLORS} 种`);
      }
      return { colors, lines };
    },
  };
}
