// Display-only mirror of which pages agents drive: main's for its own pages, a paired host's rows for pages it runs.
import { useSyncExternalStore } from 'react'
import type {
  BrowserAgentCursorEvent,
  BrowserAgentPointerPoint
} from '../../../../../shared/browser/automation/browser-agent-activity-contract'

/** A mounted page draws the cursor and glow; `show` says whether it will report the arrival. */
type BrowserAgentCursorSink = {
  show: (event: BrowserAgentCursorEvent) => boolean
  setActive: (active: boolean) => void
}

const activePageIds = new Set<string>()
/** Monotonic per-page generation bumped on active/inactive transitions to fence cached and pending pointers. */
const activityGenerationByPage = new Map<string, number>()
/** Active host-assigned activity ID per page; matches streamed pointers against the current session. */
const activeActivityIdByPage = new Map<string, string>()
/** Most recently stopped host activity ID per page so delayed packets from that session are dropped immediately. */
const stoppedActivityIdByPage = new Map<string, string>()
/** The SSH host driving a page through the desktop browser bridge, by its label. */
const controllerHostByPage = new Map<string, string>()
/** Activity no chat claimed: older CLIs, remote hosts and terminal agents. */
const lastUnclaimedPageIdByWorktree = new Map<string, string>()
const lastPageIdByChatSession = new Map<string, string>()
const lastCursorByPage = new Map<string, { event: BrowserAgentCursorEvent; generation: number }>()
const pendingCursorByPage = new Map<
  string,
  { event: BrowserAgentCursorEvent; generation: number; at: number }
>()
const sinksByPage = new Map<string, BrowserAgentCursorSink>()
const listeners = new Set<() => void>()

const MAX_TRACKED_LAST_PAGES = 200
/** Cap how long a pre-activation streamed pointer can wait for its matching active snapshot. */
const PENDING_CURSOR_MAX_AGE_MS = 1200

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function setBoundedMapValue<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_TRACKED_LAST_PAGES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
}

function setBoundedPendingCursor(
  browserPageId: string,
  entry: { event: BrowserAgentCursorEvent; generation: number; at: number }
): void {
  for (const [pageId, candidate] of pendingCursorByPage) {
    if (entry.at - candidate.at > PENDING_CURSOR_MAX_AGE_MS) {
      pendingCursorByPage.delete(pageId)
    } else {
      break
    }
  }
  setBoundedMapValue(pendingCursorByPage, browserPageId, entry)
}

function setBoundedLastPage(map: Map<string, string>, key: string, browserPageId: string): void {
  setBoundedMapValue(map, key, browserPageId)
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
  const isNewActivity =
    active && (!wasActive || (activityId !== undefined && prevActivityId !== activityId))
  let livePending: BrowserAgentCursorEvent | null = null
  if (active) {
    let currentGeneration = prevGeneration
    if (isNewActivity) {
      currentGeneration = prevGeneration + 1
      activityGenerationByPage.set(browserPageId, currentGeneration)
      lastCursorByPage.delete(browserPageId)
      if (activityId !== undefined) {
        activeActivityIdByPage.set(browserPageId, activityId)
        if (stoppedActivityIdByPage.get(browserPageId) === activityId) {
          stoppedActivityIdByPage.delete(browserPageId)
        }
      } else {
        activeActivityIdByPage.delete(browserPageId)
      }
      const pending = pendingCursorByPage.get(browserPageId)
      pendingCursorByPage.delete(browserPageId)
      const matchesActivity =
        pending !== undefined &&
        nowMs() - pending.at <= PENDING_CURSOR_MAX_AGE_MS &&
        (activityId !== undefined
          ? pending.event.activityId === activityId
          : pending.event.activityId === undefined && pending.generation === 0)
      if (matchesActivity) {
        // Deliver a fresh move+press once to the mounted viewer; strip press only from remount history.
        livePending = { ...pending.event, awaitsArrival: false }
        lastCursorByPage.set(browserPageId, {
          event: { ...pending.event, press: false, awaitsArrival: false },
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
      setBoundedMapValue(stoppedActivityIdByPage, browserPageId, prevActivityId)
    }
    activeActivityIdByPage.delete(browserPageId)
    activePageIds.delete(browserPageId)
    controllerHostByPage.delete(browserPageId)
    lastCursorByPage.delete(browserPageId)
    pendingCursorByPage.delete(browserPageId)
  }
  const sink = sinksByPage.get(browserPageId)
  sink?.setActive(active)
  if (active && livePending) {
    sink?.show(livePending)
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
    // A newer inactive snapshot supersedes any earlier unconfirmed pointer for this page.
    pendingCursorByPage.delete(browserPageId)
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
  if (!active) {
    // Drop packets known to belong to the stopped activity; stash fresh pre-activation streamed points briefly.
    if (
      !event.awaitsArrival &&
      !(
        event.activityId !== undefined &&
        stoppedActivityIdByPage.get(event.browserPageId) === event.activityId
      )
    ) {
      setBoundedPendingCursor(event.browserPageId, {
        event,
        generation,
        at: nowMs()
      })
    }
    return false
  }
  const activeActivityId = activeActivityIdByPage.get(event.browserPageId)
  if (
    activeActivityId !== undefined &&
    event.activityId !== undefined &&
    event.activityId !== activeActivityId
  ) {
    return false
  }
  lastCursorByPage.set(event.browserPageId, {
    event: { ...event, press: false, awaitsArrival: false },
    generation
  })
  return sinksByPage.get(event.browserPageId)?.show(event) ?? false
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
    stoppedActivityIdByPage.size > 0 ||
    controllerHostByPage.size > 0 ||
    lastCursorByPage.size > 0 ||
    pendingCursorByPage.size > 0 ||
    lastPageIdByChatSession.size > 0 ||
    lastUnclaimedPageIdByWorktree.size > 0
  )
}

/** Drop cached activity state referencing a closed browser page. */
export function forgetBrowserAgentPage(browserPageId: string): void {
  let changed = activePageIds.delete(browserPageId)
  changed = controllerHostByPage.delete(browserPageId) || changed
  lastCursorByPage.delete(browserPageId)
  pendingCursorByPage.delete(browserPageId)
  activityGenerationByPage.delete(browserPageId)
  activeActivityIdByPage.delete(browserPageId)
  stoppedActivityIdByPage.delete(browserPageId)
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
