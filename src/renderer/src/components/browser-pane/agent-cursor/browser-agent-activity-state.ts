// Display-only mirror of which pages agents drive: main's for its own pages, a paired host's rows for pages it runs.
import { useSyncExternalStore } from 'react'
import type {
  BrowserAgentCursorEvent,
  BrowserAgentPointerPoint
} from '../../../../../shared/browser/automation/browser-agent-activity-contract'
import {
  clearLegacyCursor,
  forgetStagedBrowserAgentPage,
  hasStagedBrowserAgentCursorState,
  isRetiredActivityId,
  pruneExpiredStagedForPage,
  retireActivityId,
  stageActivityCursor,
  stageLegacyCursor,
  takeLegacyCursor,
  takeStagedActivityCursor,
  unretireActivityId
} from './browser-agent-cursor-staging'

/** A mounted page draws the cursor and glow; `show` says whether it will report the arrival. */
type BrowserAgentCursorSink = {
  show: (event: BrowserAgentCursorEvent, receivedAt?: number) => boolean
  setActive: (active: boolean, options?: { resetCursor?: boolean }) => void
  onRevealed?: () => void
}

const activePageIds = new Set<string>()
/** Monotonic per-page generation bumped on active/inactive transitions to fence cached and legacy pointers. */
const activityGenerationByPage = new Map<string, number>()
/** Active host-assigned activity ID per page; matches streamed pointers against the current session. */
const activeActivityIdByPage = new Map<string, string>()
/** The SSH host driving a page through the desktop browser bridge, by its label. */
const controllerHostByPage = new Map<string, string>()
/** Activity no chat claimed: older CLIs, remote hosts and terminal agents. */
const lastUnclaimedPageIdByWorktree = new Map<string, string>()
const lastPageIdByChatSession = new Map<string, string>()
const lastCursorByPage = new Map<string, { event: BrowserAgentCursorEvent; generation: number }>()
const sinksByPage = new Map<string, BrowserAgentCursorSink>()
const listeners = new Set<() => void>()

const MAX_TRACKED_LAST_PAGES = 200

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function setBoundedLastPage(map: Map<string, string>, key: string, browserPageId: string): void {
  map.delete(key)
  map.set(key, browserPageId)
  if (map.size > MAX_TRACKED_LAST_PAGES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
}

function notify(): void {
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setBrowserAgentPageActive(
  browserPageId: string,
  active: boolean,
  worktreeId: string | null,
  controllerHostLabel?: string,
  agentSessionId?: string,
  activityId?: string
): void {
  const wasActive = activePageIds.has(browserPageId)
  const prevGeneration = activityGenerationByPage.get(browserPageId) ?? 0
  const prevActivityId = activeActivityIdByPage.get(browserPageId)
  const activityIdChanged =
    active && wasActive && activityId !== undefined && prevActivityId !== activityId
  const isNewActivity = active && (!wasActive || activityIdChanged)
  let livePending: { event: BrowserAgentCursorEvent; at: number } | null = null
  const now = nowMs()
  if (active) {
    if (isNewActivity) {
      const currentGeneration = prevGeneration + 1
      activityGenerationByPage.set(browserPageId, currentGeneration)
      lastCursorByPage.delete(browserPageId)
      if (activityIdChanged && prevActivityId !== undefined) {
        retireActivityId(browserPageId, prevActivityId)
      }
      let matched: { event: BrowserAgentCursorEvent; at: number } | null = null
      if (activityId !== undefined) {
        activeActivityIdByPage.set(browserPageId, activityId)
        unretireActivityId(browserPageId, activityId)
        clearLegacyCursor(browserPageId)
        matched = takeStagedActivityCursor(browserPageId, activityId, now)
      } else {
        activeActivityIdByPage.delete(browserPageId)
        // Older hosts omit activityId: allow bounded per-activation fallback excluding stopped/tagged activities.
        matched = takeLegacyCursor(browserPageId, prevGeneration, now)
      }
      if (matched) {
        // Deliver a fresh move+press once to the mounted viewer; strip press only from remount history.
        livePending = { event: { ...matched.event, awaitsArrival: false }, at: matched.at }
        lastCursorByPage.set(browserPageId, {
          event: { ...matched.event, press: false, awaitsArrival: false },
          generation: currentGeneration
        })
      }
    }
    activePageIds.add(browserPageId)
    if (controllerHostLabel) {
      controllerHostByPage.set(browserPageId, controllerHostLabel)
    } else {
      controllerHostByPage.delete(browserPageId)
    }
    if (agentSessionId) {
      setBoundedLastPage(lastPageIdByChatSession, agentSessionId, browserPageId)
    } else if (worktreeId) {
      setBoundedLastPage(lastUnclaimedPageIdByWorktree, worktreeId, browserPageId)
    }
  } else {
    if (wasActive) {
      activityGenerationByPage.set(browserPageId, prevGeneration + 1)
    }
    if (prevActivityId !== undefined) {
      retireActivityId(browserPageId, prevActivityId)
    }
    activeActivityIdByPage.delete(browserPageId)
    activePageIds.delete(browserPageId)
    controllerHostByPage.delete(browserPageId)
    lastCursorByPage.delete(browserPageId)
    clearLegacyCursor(browserPageId)
    pruneExpiredStagedForPage(browserPageId, now)
  }
  const sink = sinksByPage.get(browserPageId)
  sink?.setActive(active, { resetCursor: isNewActivity })
  if (active && livePending) {
    sink?.show(livePending.event, livePending.at)
  }
  notify()
}

/** Applies a paired host's agent mark for a page it runs; unchanged marks notify nobody. */
export function mirrorBrowserAgentPageActive(
  browserPageId: string,
  active: boolean,
  worktreeId: string,
  activityId?: string
): void {
  const isActive = activePageIds.has(browserPageId)
  const activityChanged =
    active && activityId !== undefined && activeActivityIdByPage.get(browserPageId) !== activityId
  if (isActive !== active || activityChanged) {
    setBrowserAgentPageActive(browserPageId, active, worktreeId, undefined, undefined, activityId)
  } else if (!active) {
    // A newer inactive snapshot supersedes any earlier unconfirmed legacy pointer for this page.
    clearLegacyCursor(browserPageId)
    pruneExpiredStagedForPage(browserPageId, nowMs())
  }
}

/** Shows a streamed page's agent pointer; its host never waits on this viewer, so no arrival is reported. */
export function createStreamedBrowserAgentCursor(
  getBrowserPageId: () => string
): (point: BrowserAgentPointerPoint) => void {
  let sequence = 0
  return (point) => {
    showBrowserAgentCursor({
      ...point,
      browserPageId: getBrowserPageId(),
      sequence: ++sequence,
      awaitsArrival: false
    })
  }
}

/** Answers whether a mounted, visible page took the cursor; false means nobody will see it. */
export function showBrowserAgentCursor(event: BrowserAgentCursorEvent): boolean {
  const active = activePageIds.has(event.browserPageId)
  const generation = activityGenerationByPage.get(event.browserPageId) ?? 0
  const now = nowMs()
  if (event.activityId !== undefined) {
    if (isRetiredActivityId(event.browserPageId, event.activityId)) {
      return false
    }
    const activeActivityId = activeActivityIdByPage.get(event.browserPageId)
    if (!active || (activeActivityId !== undefined && event.activityId !== activeActivityId)) {
      // Stage non-retired streamed points for an upcoming activity even while a previous activity is still mirrored.
      if (!event.awaitsArrival) {
        stageActivityCursor(event.browserPageId, event.activityId, event, now)
      }
      return false
    }
  } else if (!active) {
    // After a known stop on an older host without activityId, suppress ambiguous legacy presses until activation is confirmed.
    if (!event.awaitsArrival && !(generation > 0 && event.press)) {
      stageLegacyCursor(event.browserPageId, event, generation, now)
    }
    return false
  } else if (activeActivityIdByPage.has(event.browserPageId)) {
    return false
  }
  lastCursorByPage.set(event.browserPageId, {
    event: { ...event, press: false, awaitsArrival: false },
    generation
  })
  return sinksByPage.get(event.browserPageId)?.show(event, now) ?? false
}

/** Registers the page's agent layer, lit if an agent drives the page, cursor where it last acted. */
export function attachBrowserAgentCursorSink(
  browserPageId: string,
  sink: BrowserAgentCursorSink
): () => void {
  sinksByPage.set(browserPageId, sink)
  const active = activePageIds.has(browserPageId)
  sink.setActive(active)
  if (active) {
    const generation = activityGenerationByPage.get(browserPageId) ?? 0
    const last = lastCursorByPage.get(browserPageId)
    if (last && last.generation === generation) {
      sink.show({ ...last.event, press: false, awaitsArrival: false })
    }
  }
  return () => {
    if (sinksByPage.get(browserPageId) === sink) {
      sinksByPage.delete(browserPageId)
    }
  }
}

/** Notifies a mounted cursor sink when its page or pane reveals at unchanged dimensions (e.g. opacity 0 -> 1). */
export function notifyBrowserAgentPageRevealed(browserPageId: string): void {
  sinksByPage.get(browserPageId)?.onRevealed?.()
}

export function useBrowserAgentDrivesAnyPage(
  browserPageIds: readonly (string | null | undefined)[]
): boolean {
  const drives = (): boolean => browserPageIds.some((id) => id != null && activePageIds.has(id))
  return useSyncExternalStore(subscribe, drives, drives)
}

/** The SSH host controlling any of these pages, or null when none is (or a local agent is). */
export function useBrowserAgentControllerHost(
  browserPageIds: readonly (string | null | undefined)[]
): string | null {
  const read = (): string | null => {
    for (const id of browserPageIds) {
      const host = id != null && activePageIds.has(id) ? controllerHostByPage.get(id) : undefined
      if (host) {
        return host
      }
    }
    return null
  }
  return useSyncExternalStore(subscribe, read, read)
}

/** The page this chat's agent drove most recently; until it has claimed any, what an unclaimed agent in its worktree drove. */
export function useLastBrowserAgentPageId(
  worktreeId: string | null,
  chatSessionId: string | null
): string | null {
  // A chat that claimed activity names itself on this host, so unclaimed activity is another agent's.
  const read = (): string | null =>
    (chatSessionId ? lastPageIdByChatSession.get(chatSessionId) : undefined) ??
    (worktreeId ? lastUnclaimedPageIdByWorktree.get(worktreeId) : undefined) ??
    null
  return useSyncExternalStore(subscribe, read, read)
}

export function hasTrackedBrowserAgentPageState(): boolean {
  return (
    activePageIds.size > 0 ||
    activityGenerationByPage.size > 0 ||
    activeActivityIdByPage.size > 0 ||
    controllerHostByPage.size > 0 ||
    lastCursorByPage.size > 0 ||
    lastPageIdByChatSession.size > 0 ||
    lastUnclaimedPageIdByWorktree.size > 0 ||
    hasStagedBrowserAgentCursorState()
  )
}

/** Drop cached activity state referencing a closed browser page. */
export function forgetBrowserAgentPage(browserPageId: string): void {
  let changed = activePageIds.delete(browserPageId)
  changed = controllerHostByPage.delete(browserPageId) || changed
  lastCursorByPage.delete(browserPageId)
  activityGenerationByPage.delete(browserPageId)
  activeActivityIdByPage.delete(browserPageId)
  forgetStagedBrowserAgentPage(browserPageId)
  for (const [sessionId, pageId] of lastPageIdByChatSession) {
    if (pageId === browserPageId) {
      lastPageIdByChatSession.delete(sessionId)
      changed = true
    }
  }
  for (const [worktreeId, pageId] of lastUnclaimedPageIdByWorktree) {
    if (pageId === browserPageId) {
      lastUnclaimedPageIdByWorktree.delete(worktreeId)
      changed = true
    }
  }
  if (changed) {
    notify()
  }
}

/** Drop unclaimed browser activity cached for a removed workspace. */
export function forgetBrowserAgentWorktree(worktreeId: string): void {
  if (lastUnclaimedPageIdByWorktree.delete(worktreeId)) {
    notify()
  }
}
