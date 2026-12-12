'use client';

import { highlightRanges } from '@/lib/sessionListView';

/** `text` with every case-insensitive occurrence of `query` wrapped in <mark>. */
export default function Highlight({ text, query }: { text: string; query: string }) {
  const ranges = highlightRanges(text, query);
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    if (s > at) parts.push(text.slice(at, s));
    parts.push(
      <mark key={i} className="bg-amber-400/30 text-inherit rounded-sm px-px">{text.slice(s, e)}</mark>,
    );
    at = e;
  });
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}
