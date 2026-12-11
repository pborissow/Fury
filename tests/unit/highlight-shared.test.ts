/**
 * The shared highlighter (docs/ticket-chat-transcript-pagination.md §4.1):
 * same output as rehype-highlight for language-tagged blocks (so the hljs
 * themes and CopyableCodeBlock keep working), detection limited to the subset,
 * and no grammar compilation per processor.
 */
import { describe, it, expect } from 'vitest';
import rehypeHighlight from 'rehype-highlight';
import type { Element, Root } from 'hast';
import { rehypeHighlightShared, DETECT_SUBSET, lowlight } from '../../lib/highlight';

function tree(code: string, className?: string[]): Root {
  return {
    type: 'root',
    children: [{
      type: 'element', tagName: 'pre', properties: {},
      children: [{ type: 'element', tagName: 'code', properties: className ? { className: [...className] } : {}, children: [{ type: 'text', value: code }] }],
    }],
  };
}
const codeOf = (t: Root) => (t.children[0] as Element).children[0] as Element;
const fakeFile = { message() {} } as never;

describe('rehypeHighlightShared', () => {
  const samples: [string, string][] = [
    ['typescript', 'const x: number = 1;\nfunction f(a: string) { return a; }'],
    ['python', 'def f(x):\n    return x * 2  # comment'],
    ['json', '{"a": [1, 2, true, null]}'],
    ['bash', 'echo "$HOME" && ls -la | grep foo'],
  ];

  for (const [lang, code] of samples) {
    it(`matches rehype-highlight for a \`${lang}\` block`, () => {
      const ours = tree(code, [`language-${lang}`]);
      const theirs = tree(code, [`language-${lang}`]);
      rehypeHighlightShared({ detect: true })(ours);
      (rehypeHighlight({ detect: true }) as unknown as (t: Root, f: unknown) => void)(theirs, fakeFile);
      expect(ours).toEqual(theirs);
      expect(codeOf(ours).properties.className).toContain('hljs');
    });
  }

  it('detects untagged blocks against the subset only, adding language-*', () => {
    const t = tree('import os\n\ndef main():\n    print(os.getcwd())\n\nif __name__ == "__main__":\n    main()\n');
    rehypeHighlightShared({ detect: true })(t);
    const cls = codeOf(t).properties.className as string[];
    expect(cls[0]).toBe('hljs');
    const lang = cls.find(c => c.startsWith('language-'))!.slice('language-'.length);
    expect(DETECT_SUBSET).toContain(lang);
  });

  it('leaves untagged blocks alone without detect, and honors no-highlight', () => {
    const plain = tree('x = 1');
    rehypeHighlightShared()(plain);
    expect(codeOf(plain).properties.className).toBeUndefined();
    const off = tree('const x = 1', ['no-highlight']);
    rehypeHighlightShared({ detect: true })(off);
    expect(codeOf(off).properties.className).toEqual(['no-highlight']);
  });

  it('keeps an unknown language as plain text', () => {
    const t = tree('whatever', ['language-notalanguage']);
    rehypeHighlightShared({ detect: true })(t);
    expect(codeOf(t).children).toEqual([{ type: 'text', value: 'whatever' }]);
  });

  it('registers every language in the detection subset', () => {
    for (const lang of DETECT_SUBSET) expect(lowlight.registered(lang), lang).toBe(true);
  });

  it('only highlights code inside pre', () => {
    const inline: Root = { type: 'root', children: [{ type: 'element', tagName: 'p', properties: {}, children: [{ type: 'element', tagName: 'code', properties: { className: ['language-ts'] }, children: [{ type: 'text', value: 'x' }] }] }] };
    rehypeHighlightShared({ detect: true })(inline);
    expect(((inline.children[0] as Element).children[0] as Element).properties.className).toEqual(['language-ts']);
  });
});
