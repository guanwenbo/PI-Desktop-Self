import type { SessionDetail, UiMessage } from "@pi-desktop/shared";
import { dedupeSessionMessages, mergeLiveSessionMessages, upsertLiveSessionMessage } from "./session-transcript";
import {
  getSessionMessageSnapshot,
  registerSessionMessageReplacement,
  registerSessionMessageReplacements,
  type SessionMessageSnapshot,
} from "./session-transcript-updates";

export type TranscriptSearchTarget = {
  sessionId: string;
  messageId: string;
  query: string;
  requestId: number;
};

/** One renderer reading range, shared by ordinary history and search navigation. */
export type TranscriptView = {
  messages: UiMessage[];
  messageStart: number;
  messageEnd?: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  parentMessage?: UiMessage;
  focus: TranscriptSearchTarget | null;
  /** A bookmarked historical range, without search navigation/highlighting. */
  restored?: boolean;
  loading: "target" | "before" | "after" | null;
};

export const EMPTY_TRANSCRIPT: UiMessage[] = [];
export const TRANSCRIPT_PAGE_SIZE = 100;
export const TRANSCRIPT_SEARCH_PAGE_SIZE = 60;
export const TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;
// Rows one reading view keeps loaded.
//
// Paging older history merged pages forever: a session with tens of thousands
// of messages accumulated every page the reader had scrolled through, and each
// row carries up to TRANSCRIPT_CONTENT_LIMIT of content. On a 329 MB session
// that put ~2.5 GB of retained strings and objects inside one renderer.
//
// The mounted DOM was never the problem — TRANSCRIPT_WINDOW_MIN bounds that.
// This bounds the data behind it. Scrollback beyond the cap is not lost: the
// host still holds every message, and reaching the top asks it for the next
// page again.
export const TRANSCRIPT_MAX_LOADED = 2000;

/** Reading ownership is independent of whether its range reaches live output. */
export function isTranscriptAtLiveTail(
  live: readonly UiMessage[],
  messages: readonly UiMessage[],
  view?: TranscriptView,
): boolean {
  if (view?.focus || view?.hasMoreAfter) return false;
  // The canonical surface must show first-event waits even before it has rows.
  if (!view) return true;
  const tailId = live.at(-1)?.id;
  return Boolean(tailId) && messages.at(-1)?.id === tailId;
}

export function transcriptViewFromSession(
  session: SessionDetail,
  focus: TranscriptSearchTarget | null = null,
): TranscriptView {
  return {
    messages: session.messages,
    messageStart: session.messageStart ?? 0,
    messageEnd: session.messageEnd,
    hasMoreBefore: session.hasMoreBefore === true,
    hasMoreAfter: session.hasMoreAfter === true,
    parentMessage: session.navigationParent,
    focus,
    loading: null,
  };
}

type ReadingProjection = {
  source: SessionMessageSnapshot;
  messages: UiMessage[];
};

// One current projection per reading view/live owner, not a linked generation
// history. Replacing/evicting a view releases its cache. A new live owner or
// structural edit takes the full merge path; skipped renders compare blocks.
const readingProjections = new WeakMap<TranscriptView, WeakMap<object, ReadingProjection>>();

function withNavigationParent(messages: UiMessage[], parent?: UiMessage): UiMessage[] {
  if (!parent) return messages;
  const snapshot = getSessionMessageSnapshot(messages);
  const index = snapshot.positions.get(parent.id);
  if (index === undefined) return [parent, ...messages];
  if (messages[index] === parent) return messages;
  // A neighboring page may contain an earlier physical copy of the Task.
  if (!snapshot.unique) return messages.map((message) => message.id === parent.id ? parent : message);
  const next = messages.slice();
  next[index] = parent;
  return registerSessionMessageReplacement(messages, next, index);
}

function replaceReadingOverlap(
  cached: ReadingProjection,
  source: SessionMessageSnapshot,
  parent?: UiMessage,
): UiMessage[] | undefined {
  if (!source.unique || source.positions !== cached.source.positions) return undefined;
  if (source === cached.source) return cached.messages;
  const output = getSessionMessageSnapshot(cached.messages);
  let next: UiMessage[] | undefined;
  const changed: number[] = [];
  for (let blockIndex = 0; blockIndex < source.blocks.length; blockIndex++) {
    const block = source.blocks[blockIndex];
    const previous = cached.source.blocks[blockIndex];
    if (block === previous) continue;
    for (let index = 0; index < block.length; index++) {
      const message = block[index];
      if (message === previous[index]) continue;
      // Timestamp corrections can move live-only rows across the durable
      // window. Content/status/role updates cannot change that merge ordering.
      if (message.createdAt !== previous[index].createdAt) return undefined;
      if (parent && message.id === parent.id) continue;
      const position = output.positions.get(message.id);
      if (position === undefined) return undefined;
      if (cached.messages[position] === message) continue;
      next ??= cached.messages.slice();
      next[position] = message;
      changed.push(position);
    }
  }
  return next ? registerSessionMessageReplacements(cached.messages, next, changed) : cached.messages;
}

/** Live output remains authoritative outside an explicit historical search. */
export function transcriptViewMessages(live: UiMessage[], view?: TranscriptView): UiMessage[] {
  if (!view) return live;
  // Search holds its selected snapshot. Restoration only stays isolated while
  // unread physical pages separate it from the live tail.
  if (view.focus || (view.restored && view.hasMoreAfter))
    return withNavigationParent(view.messages, view.parentMessage);

  const normalized = dedupeSessionMessages(live);
  const source = getSessionMessageSnapshot(normalized);
  let projections = readingProjections.get(view);
  if (!projections) {
    projections = new WeakMap();
    readingProjections.set(view, projections);
  }
  const cached = projections.get(source.owner);
  let messages = cached && replaceReadingOverlap(cached, source, view.parentMessage);
  if (!messages) {
    // The live cache can start before a short restored range. Joining at the
    // first overlapping identity avoids prepending rows and moving the anchor;
    // without overlap, do not invent continuity across an unknown gap.
    const restoredStart = view.restored
      ? normalized.findIndex((message) => getSessionMessageSnapshot(view.messages).positions.has(message.id))
      : 0;
    const liveTail = restoredStart < 0 ? EMPTY_TRANSCRIPT : normalized.slice(restoredStart);
    messages = withNavigationParent(
      mergeLiveSessionMessages(view.messages, liveTail).map((message) => {
        // A stale reading snapshot must not outrank the canonical row, even
        // when a previously streaming row has just completed.
        const index = source.positions.get(message.id);
        return index === undefined ? message : normalized[index];
      }),
      view.parentMessage,
    );
    getSessionMessageSnapshot(messages);
  }
  projections.set(source.owner, { source, messages });
  return messages;
}

export function extendTranscriptView(
  view: TranscriptView,
  session: SessionDetail,
  direction: "before" | "after",
): TranscriptView {
  const merged = dedupeSessionMessages(
    direction === "before"
      ? [...session.messages, ...view.messages]
      : [...view.messages, ...session.messages],
  );
  const focused = view.messages.find((message) => message.id === view.focus?.messageId);
  const messages = focused ? upsertLiveSessionMessage(merged, focused) : merged;
  // Bounded loaded range. Which end gives way depends on what the reader asked
  // for: paging older history must keep the page they just loaded, so the newest
  // rows are the ones that go — otherwise the page arrives and is dropped in the
  // same breath and the reader can never scroll past the cap. Paging newer than
  // the tail is the mirror image. A search-navigation view is left alone: its
  // window is one page around the hit, and trimming under a jump target would
  // break the navigation it exists for.
  const overflow =
    view.focus || messages.length <= TRANSCRIPT_MAX_LOADED
      ? 0
      : messages.length - TRANSCRIPT_MAX_LOADED;
  const keepingHistory = direction === "before";
  const dropped = overflow > 0 ? overflow : 0;
  return {
    ...view,
    messages:
      dropped === 0
        ? messages
        : keepingHistory
          ? messages.slice(0, TRANSCRIPT_MAX_LOADED)
          : messages.slice(dropped),
    // An overlap at either end is harmless (pages are deduplicated when merged),
    // a gap would not be, so a boundary only moves as far as it must.
    messageStart:
      Math.min(view.messageStart, session.messageStart ?? 0) +
      (keepingHistory ? 0 : dropped),
    messageEnd:
      Math.max(view.messageEnd ?? 0, session.messageEnd ?? 0) -
      (keepingHistory ? dropped : 0),
    hasMoreBefore:
      (!keepingHistory && dropped > 0) ||
      (direction === "before" ? session.hasMoreBefore === true : view.hasMoreBefore),
    hasMoreAfter:
      (keepingHistory && dropped > 0) ||
      (direction === "after" ? session.hasMoreAfter === true : view.hasMoreAfter),
    loading: null,
  };
}

/** Hydrating or appending is safe; a canonical rewrite invalidates older snapshots. */
export function transcriptWasRewritten(previous: UiMessage[], next: UiMessage[]): boolean {
  const current = new Map(next.map((message) => [message.id, message]));
  return previous.some((message) => {
    const replacement = current.get(message.id);
    return (
      !replacement ||
      replacement.content !== message.content ||
      replacement.activeRevision !== message.activeRevision
    );
  });
}
