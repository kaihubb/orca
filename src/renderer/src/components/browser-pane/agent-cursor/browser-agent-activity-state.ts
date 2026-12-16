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
  retireActivityId,
  stageActivityCursor,
  stageLegacyCursor,
  takeStagedActivityCursor,
  type StagedCursorPoint
} from './browser-agent-cursor-staging'

/** A mounted page draws the cursor and glow; `show` says whether it will report the arrival. */
type BrowserAgentCursorSink = {
  show: (event: BrowserAgentCursorEvent, receivedAt?: number) => boolean
  setActive: (active: boolean, options?: { resetCursor?: boolean }) => void
  onRevealed?: () => void
}

export type BrowserAgentMirror = { environmentId: string; worktreeId: string }

type BrowserAgentActivity = {
  activityId?: string
  controllerHostLabel?: string
  mirror?: BrowserAgentMirror
}

const activeByPage = new Map<string, BrowserAgentActivity>()
/** Monotonic per-page generation bumped on active/inactive transitions to fence cached and legacy pointers. */
const activityGenerationByPage = new Map<string, number>()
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
  updateBrowserAgentPage(
    browserPageId,
    active ? { activityId, controllerHostLabel } : null,
    worktreeId,
    agentSessionId
  )
}

function updateBrowserAgentPage(
  browserPageId: string,
  activity: BrowserAgentActivity | null,
  worktreeId: string | null,
  agentSessionId?: string
): void {
  const previous = activeByPage.get(browserPageId)
  const active = activity !== null
  const prevGeneration = activityGenerationByPage.get(browserPageId) ?? 0
  const prevActivityId = previous?.activityId
  const activityId = activity?.activityId
  const isNewActivity =
    active &&
    (!previous ||
      prevActivityId !== activityId ||
      previous.mirror?.environmentId !== activity.mirror?.environmentId ||
      previous.mirror?.worktreeId !== activity.mirror?.worktreeId)
  // A client may already be driving the page when its placement reaches the mirror.
  if (activity?.mirror && previous && (!previous.mirror || !isNewActivity)) {
    return
  }
  let livePending: StagedCursorPoint | null = null
  if (isNewActivity || (!active && previous)) {
    activityGenerationByPage.set(browserPageId, prevGeneration + 1)
    lastCursorByPage.delete(browserPageId)
    if (prevActivityId !== undefined) {
      retireActivityId(browserPageId, prevActivityId)
    }
  }
  if (active) {
    if (isNewActivity) {
      livePending = takeStagedActivityCursor(browserPageId, activityId, prevGeneration, nowMs())
      if (livePending) {
        // Deliver the fresh press once, retaining only the position for remounts.
        lastCursorByPage.set(browserPageId, {
          event: { ...livePending.event, press: false, awaitsArrival: false },
          generation: prevGeneration + 1
        })
      }
    }
    activeByPage.set(browserPageId, activity)
    if (agentSessionId) {
      setBoundedLastPage(lastPageIdByChatSession, agentSessionId, browserPageId)
    } else if (worktreeId) {
      setBoundedLastPage(lastUnclaimedPageIdByWorktree, worktreeId, browserPageId)
    }
  } else {
    activeByPage.delete(browserPageId)
    clearLegacyCursor(browserPageId)
  }
  const sink = sinksByPage.get(browserPageId)
  sink?.setActive(active, { resetCursor: isNewActivity })
  if (livePending) {
    sink?.show({ ...livePending.event, awaitsArrival: false }, livePending.at)
  }
  notify()
}

export function activateMirroredBrowserAgentPage(
  pageId: string,
  mirror: BrowserAgentMirror,
  activityId?: string
): void {
  updateBrowserAgentPage(pageId, { activityId, mirror }, mirror.worktreeId)
}

export function releaseMirroredBrowserAgentPages(
  matches: (mirror: BrowserAgentMirror, pageId: string) => boolean,
  reason: 'stopped' | 'retired'
): void {
  for (const [pageId, { mirror }] of activeByPage) {
    if (mirror && matches(mirror, pageId)) {
      if (reason === 'retired') {
        forgetBrowserAgentPage(pageId)
      } else {
        updateBrowserAgentPage(pageId, null, mirror.worktreeId)
      }
    }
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
  const active = activeByPage.get(event.browserPageId)
  const generation = activityGenerationByPage.get(event.browserPageId) ?? 0
  const now = nowMs()
  if (event.activityId !== undefined) {
    if (isRetiredActivityId(event.browserPageId, event.activityId)) {
      return false
    }
    if (!active || (active.activityId !== undefined && event.activityId !== active.activityId)) {
      // Stage non-retired streamed points for an upcoming activity even while a previous activity is still mirrored.
      if (!event.awaitsArrival) {
        stageActivityCursor(event.browserPageId, event.activityId, event, now)
      }
      return false
    }
  } else if (!active) {
    if (!event.awaitsArrival) {
      // After a legacy stop the position is useful, but a press may belong to the previous activity.
      const point = generation > 0 && event.press ? { ...event, press: false } : event
      stageLegacyCursor(event.browserPageId, point, generation, now)
    }
    return false
  } else if (active.activityId !== undefined) {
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
  const active = activeByPage.has(browserPageId)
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
  const drives = (): boolean => browserPageIds.some((id) => id != null && activeByPage.has(id))
  return useSyncExternalStore(subscribe, drives, drives)
}

/** The SSH host controlling any of these pages, or null when none is (or a local agent is). */
export function useBrowserAgentControllerHost(
  browserPageIds: readonly (string | null | undefined)[]
): string | null {
  const read = (): string | null => {
    for (const id of browserPageIds) {
      const host = id != null && activeByPage.get(id)?.controllerHostLabel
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
    activeByPage.size > 0 ||
    activityGenerationByPage.size > 0 ||
    lastCursorByPage.size > 0 ||
    lastPageIdByChatSession.size > 0 ||
    lastUnclaimedPageIdByWorktree.size > 0 ||
    hasStagedBrowserAgentCursorState()
  )
}

/** Drop cached activity state referencing a closed browser page. */
export function forgetBrowserAgentPage(browserPageId: string): void {
  let changed = activeByPage.delete(browserPageId)
  if (changed) {
    sinksByPage.get(browserPageId)?.setActive(false)
  }
  lastCursorByPage.delete(browserPageId)
  activityGenerationByPage.delete(browserPageId)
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
