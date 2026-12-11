'use client';

import { memo, useMemo, useState } from 'react';
import { RotateCcw, Volume2, VolumeX, Loader2, ImageOff } from 'lucide-react';
import ChatBubble from '@/components/ChatBubble';
import ImageViewerDialog from '@/components/ImageViewerDialog';
import MarkdownBody from '@/components/chat/MarkdownBody';
import type { TranscriptMsg, TranscriptImagePart } from '@/lib/types';
import { groupTurns, type Turn } from '@/lib/transcriptTurns';

/** A rendered message: loaded ones carry their absolute `seq`; the plan bubble
 *  and optimistic overlay messages don't. */
type RenderMsg = TranscriptMsg & { seq?: number };

/**
 * One attached image in a transcript bubble. Renders inline (dataUrl), from the
 * per-session store (hash → /api/images/<sessionId>/<hash>), or as a graceful
 * placeholder chip (ephemerally-scrubbed image, or a persisted image whose
 * bytes were purged on archive → 404). A store image that 404s falls back to
 * the same placeholder.
 */
/** Resolvable source for an image part, or null (placeholder / purged). */
function srcForPart(part: TranscriptImagePart, sessionId?: string): string | null {
  if (part.placeholder) return null;
  if (part.dataUrl) return part.dataUrl;
  if (part.hash && sessionId) {
    return `/api/images/${encodeURIComponent(sessionId)}/${encodeURIComponent(part.hash)}`;
  }
  return null;
}

function ImageThumb({ part, sessionId, onOpen }: {
  part: TranscriptImagePart;
  sessionId?: string;
  /** Open the full-size viewer on this thumbnail (index handled by the parent). */
  onOpen?: () => void;
}) {
  const [errored, setErrored] = useState(false);

  const src = srcForPart(part, sessionId);

  if (!src || errored) {
    return (
      <div
        className="flex items-center gap-1.5 h-16 px-3 rounded border border-dashed border-border bg-background/40 text-xs text-muted-foreground"
        title="Image no longer available"
      >
        <ImageOff className="h-3.5 w-3.5" />
        <span>image</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpen?.()}
      className="cursor-zoom-in rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring hover:brightness-110 transition-[filter]"
      title="Click to view full size"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt="attachment"
        className="max-h-64 max-w-[240px] rounded border border-border object-contain"
        onError={() => setErrored(true)}
      />
    </button>
  );
}

/** What a click on a bubble thumbnail opens: the bubble's resolvable sources
 *  (the viewer's carousel set) and which one was clicked. */
export interface ImageViewerTarget {
  sources: string[];
  index: number;
}

function ImageParts({ images, sessionId, onOpen }: {
  images?: TranscriptImagePart[];
  sessionId?: string;
  onOpen?: (target: ImageViewerTarget) => void;
}) {
  if (!images || images.length === 0) return null;
  // The carousel cycles this bubble's RESOLVABLE images; placeholder chips
  // (scrubbed/purged) render but aren't part of the set.
  const sources = images
    .map(part => srcForPart(part, sessionId))
    .filter((s): s is string => s !== null);
  return (
    <div className="flex flex-wrap gap-2 mt-2" data-testid="bubble-images">
      {images.map((part, idx) => {
        const src = srcForPart(part, sessionId);
        return (
          <ImageThumb
            key={idx}
            part={part}
            sessionId={sessionId}
            onOpen={src ? () => onOpen?.({ sources, index: sources.indexOf(src) }) : undefined}
          />
        );
      })}
    </div>
  );
}

export interface RewindInfo {
  /** Absolute turn ordinal (firstTurnOrdinal + position in the loaded turns). */
  turnIndex: number;
  userMessage: string;
  fullMessage: string;
  timestamp: string;
  uuid?: string;
  seq?: number;
}

interface TranscriptRendererProps {
  historyTranscript: RenderMsg[];
  transcriptOverlayMessages: { role: 'user' | 'assistant'; content: string; images?: TranscriptImagePart[] }[];
  overlayInsertPoint: number | null;
  /** Session in view — used to build /api/images/<sessionId>/<hash> URLs. */
  sessionId?: string;
  transcriptLoading: boolean;
  /** Turns before the first loaded one (paged transcripts): makes turn ordinals absolute. */
  firstTurnOrdinal?: number;
  onRewindConfirm: (info: RewindInfo) => void;
  onIntermediaryView: (messages: TranscriptMsg[]) => void;
  ttsEnabled?: boolean;
  ttsPlaying?: 'loading' | 'playing' | 'paused' | 'idle';
  onTtsToggle?: () => void;
  onTtsCancel?: () => void;
  lastAssistantRef?: React.RefObject<HTMLDivElement | null>;
}

/**
 * A stable React key for a turn: the user message's uuid, else the seq of its
 * first message — never its position, which shifts when older pages prepend.
 */
function turnKey(turn: Turn<RenderMsg>, i: number): string {
  if (turn.user?.uuid) return turn.user.uuid;
  const first = turn.user ?? turn.intermediaries[0] ?? turn.assistant;
  if (first?.seq != null) return `seq-${first.seq}`;
  return `pos-${i}`;
}

interface TurnViewProps {
  turn: Turn<RenderMsg>;
  turnKey: string;
  /** Absolute turn ordinal (rewind numbering, test ids). */
  ordinal: number;
  showRewind: boolean;
  isLastAssistant: boolean;
  sessionId?: string;
  /** Only for the last assistant turn (undefined elsewhere), so a TTS state
   *  change re-renders one turn, not all of them. */
  ttsEnabled?: boolean;
  ttsPlaying?: TranscriptRendererProps['ttsPlaying'];
  onTtsToggle?: () => void;
  onTtsCancel?: () => void;
  lastAssistantRef?: React.RefObject<HTMLDivElement | null>;
  onRewindConfirm: TranscriptRendererProps['onRewindConfirm'];
  onIntermediaryView: TranscriptRendererProps['onIntermediaryView'];
  onImageOpen: (target: ImageViewerTarget) => void;
}

function sameElements<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Re-render a turn only when what it shows changed: its messages (by object
 * identity — refreshes reuse unchanged objects, see reconcileMessages), its
 * flags, or — for the last assistant turn only — the TTS state. Callbacks must
 * be referentially stable (they are compared too).
 */
function sameTurnProps(a: TurnViewProps, b: TurnViewProps): boolean {
  return a.turn.user === b.turn.user
    && a.turn.assistant === b.turn.assistant
    && sameElements(a.turn.intermediaries, b.turn.intermediaries)
    && a.turnKey === b.turnKey
    && a.ordinal === b.ordinal
    && a.showRewind === b.showRewind
    && a.isLastAssistant === b.isLastAssistant
    && a.sessionId === b.sessionId
    && a.ttsEnabled === b.ttsEnabled
    && a.ttsPlaying === b.ttsPlaying
    && a.onTtsToggle === b.onTtsToggle
    && a.onTtsCancel === b.onTtsCancel
    && a.lastAssistantRef === b.lastAssistantRef
    && a.onRewindConfirm === b.onRewindConfirm
    && a.onIntermediaryView === b.onIntermediaryView
    && a.onImageOpen === b.onImageOpen;
}

const TurnView = memo(function TurnView({
  turn, turnKey: key, ordinal, showRewind, isLastAssistant, sessionId,
  ttsEnabled, ttsPlaying, onTtsToggle, onTtsCancel, lastAssistantRef,
  onRewindConfirm, onIntermediaryView, onImageOpen,
}: TurnViewProps) {
  // The "+N intermediary" chip. Normally lives on the Claude bubble, but a
  // text-less question turn has no Claude bubble — there we anchor it to the You
  // bubble so the user's answer stays reachable instead of vanishing.
  const intermediaryChip = (intermediaries: TranscriptMsg[]) => (
    <span
      className="text-[10px] text-muted-foreground bg-background border border-border rounded px-1.5 py-0.5 cursor-pointer hover:border-ring hover:text-foreground transition-colors"
      onClick={() => onIntermediaryView(intermediaries)}
    >
      +{intermediaries.length} intermediary
    </span>
  );
  // data-msg-index is the message's ABSOLUTE index (seq) — what Search deep
  // links carry. The plan bubble and the optimistic (overlay) prompt have no
  // seq, so they get no index: a position in the loaded array would read as a
  // seq and could match a deep link to a different message.
  const userIndex = turn.user?.seq;
  const assistantIndex = turn.assistant?.seq;

  return (
    <div className="space-y-3" data-turn-key={key}>
      {turn.user && (
        <div className="flex justify-end items-center group/rewind" data-msg-index={userIndex} data-anchor-key={`${key}:u`}>
          {showRewind && (
            <button
              data-testid={`rewind-turn-${ordinal}`}
              onClick={() => onRewindConfirm({
                turnIndex: ordinal,
                userMessage: turn.user!.content.length > 80
                  ? turn.user!.content.substring(0, 80) + '...'
                  : turn.user!.content,
                fullMessage: turn.user!.content,
                timestamp: turn.user!.timestamp,
                uuid: turn.user!.uuid,
                seq: turn.user!.seq,
              })}
              className="opacity-0 group-hover/rewind:opacity-100 transition-opacity mr-2 p-1 rounded hover:bg-muted"
              title="Rewind to before this message"
            >
              <RotateCcw className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          )}
          <ChatBubble
            label="You"
            className="max-w-[85%] rounded-lg pl-4 pr-2 py-2 border bg-bubble-user text-bubble-user-foreground border-bubble-user-border"
            rawContent={turn.user.content}
            isMarkdown
            // A text-less question turn has no Claude bubble to carry the chip;
            // surface it here so the answer is still reachable.
            headerExtra={!turn.assistant && turn.intermediaries.length > 0 ? intermediaryChip(turn.intermediaries) : undefined}
          >
            {turn.user.content && (
              <div className="prose-chat prose-invert max-w-none">
                <MarkdownBody content={turn.user.content} variant="user" />
              </div>
            )}
            <ImageParts images={turn.user.images} sessionId={sessionId} onOpen={onImageOpen} />
          </ChatBubble>
        </div>
      )}
      {turn.assistant && (
        <div className="flex justify-start" data-testid="claude-turn" data-msg-index={assistantIndex} data-anchor-key={`${key}:a`} ref={isLastAssistant ? lastAssistantRef : undefined}>
          <ChatBubble
            label="Claude"
            className="max-w-[85%] rounded-lg pl-4 pr-2 py-2 border bg-elevated text-foreground border-border transition-colors"
            rawContent={turn.assistant.content}
            isMarkdown
            headerExtra={<>
              {ttsEnabled && isLastAssistant && (
                ttsPlaying === 'loading' ? (
                  <button
                    onClick={onTtsCancel}
                    className="text-muted-foreground hover:text-foreground transition-colors"
                    title="Cancel audio generation"
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  </button>
                ) : (
                  <button
                    onClick={onTtsToggle}
                    className="text-muted-foreground hover:text-foreground transition-colors"
                    title={ttsPlaying === 'playing' ? 'Stop audio' : 'Play audio'}
                  >
                    {ttsPlaying === 'playing'
                      ? <Volume2 className="h-3.5 w-3.5" />
                      : <VolumeX className="h-3.5 w-3.5" />
                    }
                  </button>
                )
              )}
              {turn.intermediaries.length > 0 && intermediaryChip(turn.intermediaries)}
            </>}
          >
            <div className="prose-chat max-w-none">
              <MarkdownBody content={turn.assistant.content} variant="assistant" />
            </div>
          </ChatBubble>
        </div>
      )}
    </div>
  );
}, sameTurnProps);

export default function TranscriptRenderer({
  historyTranscript,
  transcriptOverlayMessages,
  overlayInsertPoint,
  transcriptLoading,
  firstTurnOrdinal = 0,
  onRewindConfirm,
  onIntermediaryView,
  ttsEnabled,
  ttsPlaying,
  onTtsToggle,
  onTtsCancel,
  lastAssistantRef,
  sessionId,
}: TranscriptRendererProps) {
  // Full-size viewer for a clicked thumbnail. One instance for the whole
  // transcript; holds the clicked bubble's resolvable sources (the carousel
  // set) and which one was clicked.
  const [viewerTarget, setViewerTarget] = useState<ImageViewerTarget | null>(null);

  // Merge overlay messages into transcript at the correct chronological
  // position, then group the flat list into turns (user prompt + final
  // assistant reply + intermediaries). See lib/transcriptTurns for the
  // askAnswer + assistant-null handling; kept pure there so it's unit-testable.
  // Memoized: an unrelated re-render must not regroup.
  const turns = useMemo(() => {
    const overlayAsTranscript: RenderMsg[] = transcriptOverlayMessages.map(m => ({
      role: m.role, content: m.content, timestamp: '', images: m.images,
    }));
    let allMessages: RenderMsg[];
    if (overlayInsertPoint != null && overlayAsTranscript.length > 0) {
      allMessages = [
        ...historyTranscript.slice(0, overlayInsertPoint),
        ...overlayAsTranscript,
        ...historyTranscript.slice(overlayInsertPoint),
      ];
    } else if (overlayAsTranscript.length > 0) {
      allMessages = [...historyTranscript, ...overlayAsTranscript];
    } else {
      allMessages = historyTranscript;
    }
    return groupTurns(allMessages);
  }, [historyTranscript, transcriptOverlayMessages, overlayInsertPoint]);

  // Find the last turn that has an assistant response (for TTS button placement)
  let lastAssistantTurnIndex = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].assistant) { lastAssistantTurnIndex = i; break; }
  }

  return (
    <>
      {turns.map((turn, i) => {
        const key = turnKey(turn, i);
        const ordinal = firstTurnOrdinal + i;
        const isLastAssistant = i === lastAssistantTurnIndex;
        return (
          <TurnView
            key={key}
            turn={turn}
            turnKey={key}
            ordinal={ordinal}
            // No rewind on the session's first turn (absolute, not loaded-first).
            showRewind={ordinal > 0 && !transcriptLoading}
            isLastAssistant={isLastAssistant}
            sessionId={sessionId}
            ttsEnabled={isLastAssistant ? ttsEnabled : undefined}
            ttsPlaying={isLastAssistant ? ttsPlaying : undefined}
            onTtsToggle={isLastAssistant ? onTtsToggle : undefined}
            onTtsCancel={isLastAssistant ? onTtsCancel : undefined}
            lastAssistantRef={isLastAssistant ? lastAssistantRef : undefined}
            onRewindConfirm={onRewindConfirm}
            onIntermediaryView={onIntermediaryView}
            onImageOpen={setViewerTarget}
          />
        );
      })}
      <ImageViewerDialog
        images={viewerTarget?.sources ?? null}
        initialIndex={viewerTarget?.index ?? 0}
        onClose={() => setViewerTarget(null)}
      />
    </>
  );
}
