'use client';

import { memo, type ComponentProps } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import CopyableCodeBlock from '@/components/CopyableCodeBlock';
import { rehypeHighlightShared } from '@/lib/highlight';

/**
 * The one place markdown is rendered (docs/ticket-chat-transcript-pagination.md
 * §4.1). Memoized on (content, variant), and every plugin list and component map
 * is a module-level constant, so a re-render of the parent never re-parses or
 * re-highlights an unchanged body.
 *
 * Variants:
 *  - `user`      — a "You" bubble: highlighted (with detection), copyable code blocks.
 *  - `assistant` — a "Claude" bubble: as `user`, plus links open in a new tab.
 *  - `plain`     — highlights only language-tagged blocks; default elements.
 *  - `document`  — a rendered .md file: tagged blocks only, `hljs` on every <code>.
 *  - `context`   — quoted prose (the question dialog): no highlighting; copyable
 *                  code blocks, external links.
 */
export type MarkdownVariant = 'user' | 'assistant' | 'plain' | 'document' | 'context';

const ExternalLink = ({ node: _node, ...props }: ComponentProps<'a'> & { node?: unknown }) => (
  <a {...props} target="_blank" rel="noopener noreferrer" />
);

const DocumentCode: Components['code'] = ({ className, children, node: _node, ...props }) => {
  // rehypeHighlightShared adds hljs + language-* classes to fenced blocks.
  // Ensure the hljs class is always present so the theme applies.
  const hasHljs = className?.includes('hljs');
  const cls = hasHljs ? className : `hljs ${className || ''}`.trim();
  return <code className={cls} {...props}>{children}</code>;
};

const REMARK = [remarkGfm];
const REHYPE_DETECT: NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [[rehypeHighlightShared, { detect: true }]];
const REHYPE_TAGGED: NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [rehypeHighlightShared];
const REHYPE_NONE: NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [];

const USER_COMPONENTS: Components = { pre: CopyableCodeBlock };
const ASSISTANT_COMPONENTS: Components = { pre: CopyableCodeBlock, a: ExternalLink };
const DOCUMENT_COMPONENTS: Components = { code: DocumentCode };
const CONTEXT_COMPONENTS: Components = { pre: CopyableCodeBlock, a: ExternalLink };

const CONFIG: Record<MarkdownVariant, { rehype: typeof REHYPE_NONE; components?: Components }> = {
  user: { rehype: REHYPE_DETECT, components: USER_COMPONENTS },
  assistant: { rehype: REHYPE_DETECT, components: ASSISTANT_COMPONENTS },
  plain: { rehype: REHYPE_TAGGED },
  document: { rehype: REHYPE_TAGGED, components: DOCUMENT_COMPONENTS },
  context: { rehype: REHYPE_NONE, components: CONTEXT_COMPONENTS },
};

function MarkdownBody({ content, variant }: { content: string; variant: MarkdownVariant }) {
  const { rehype, components } = CONFIG[variant];
  return (
    <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={rehype} components={components}>
      {content}
    </ReactMarkdown>
  );
}

export default memo(MarkdownBody, (a, b) => a.content === b.content && a.variant === b.variant);
