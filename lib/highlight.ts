/**
 * One shared syntax highlighter for every rendered markdown body
 * (docs/ticket-chat-transcript-pagination.md §4.1).
 *
 * `rehype-highlight` calls `createLowlight(common)` in its attacher, and
 * react-markdown builds a new processor (so runs the attacher again) on every
 * render. That recompiled the ~37 bundled grammars per bubble per render, and
 * with `detect: true` ran auto-detection against all of them for every code
 * block without a language tag. This module creates ONE lowlight instance and
 * a tiny rehype plugin that uses it.
 *
 * Output matches rehype-highlight's (the `hljs` class on the <code>, plus
 * `language-<name>` when the language was detected), so app/hljs-themes.css and
 * CopyableCodeBlock keep working unchanged.
 */

import { common, createLowlight } from 'lowlight';
import powershell from 'highlight.js/lib/languages/powershell';
import type { Element, ElementContent, Root, RootContent, Text } from 'hast';

/** The module-level instance: grammars compile lazily, once, on first use. */
export const lowlight = createLowlight({ ...common, powershell });

/**
 * Languages tried when a code block has NO language tag. Detection runs every
 * grammar in the list over the block, so it is kept to what transcripts
 * actually contain instead of everything registered.
 */
export const DETECT_SUBSET: readonly string[] = [
  'typescript', 'javascript', 'python', 'java', 'bash', 'shell', 'powershell', 'json', 'sql',
  'xml', 'css', 'yaml', 'markdown', 'diff', 'csharp', 'go', 'rust', 'cpp', 'c', 'ini',
];

export interface SharedHighlightOptions {
  /** Guess the language of untagged blocks (against DETECT_SUBSET). */
  detect?: boolean;
}

/** The language named by a `language-*` / `lang-*` class; false for `no-highlight`. */
function languageOf(node: Element): string | false | undefined {
  const list = node.properties?.className;
  if (!Array.isArray(list)) return undefined;
  let name: string | undefined;
  for (const raw of list) {
    const value = String(raw);
    if (value === 'no-highlight' || value === 'nohighlight') return false;
    if (!name && value.startsWith('lang-')) name = value.slice(5);
    if (!name && value.startsWith('language-')) name = value.slice(9);
  }
  return name;
}

/** Text content of a hast subtree (what `hast-util-to-text` returns for a <code> in <pre>). */
function textOf(node: Element | Root | RootContent): string {
  if (node.type === 'text') return (node as Text).value;
  if ('children' in node && Array.isArray(node.children)) {
    let out = '';
    for (const child of node.children) out += textOf(child as RootContent);
    return out;
  }
  return '';
}

function walk(node: Root | Element, detect: boolean): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue;
    if (node.type === 'element' && node.tagName === 'pre' && child.tagName === 'code') {
      highlightCode(child, detect);
      continue;
    }
    walk(child, detect);
  }
}

function highlightCode(node: Element, detect: boolean): void {
  const lang = languageOf(node);
  if (lang === false || (!lang && !detect)) return;

  if (!Array.isArray(node.properties.className)) node.properties.className = [];
  const classes = node.properties.className as (string | number)[];
  if (!classes.includes('hljs')) classes.unshift('hljs');

  const text = textOf(node);
  let result: Root;
  try {
    result = lang
      ? lowlight.highlight(lang, text)
      : lowlight.highlightAuto(text, { subset: DETECT_SUBSET as string[] });
  } catch (err) {
    // An unregistered language tag: leave the block as plain text (rehype-highlight
    // reports a vfile message and does the same).
    if (lang && err instanceof Error && /Unknown language/.test(err.message)) return;
    throw err;
  }
  const detected = (result.data as { language?: string } | undefined)?.language;
  if (!lang && detected) classes.push('language-' + detected);
  if (result.children.length > 0) node.children = result.children as ElementContent[];
}

/**
 * rehype plugin: highlight `pre > code` blocks with the shared instance. The
 * attacher does no work (no grammar compilation), so creating a processor per
 * render is cheap.
 */
export function rehypeHighlightShared(options?: SharedHighlightOptions) {
  const detect = !!options?.detect;
  return (tree: Root) => {
    walk(tree, detect);
  };
}
