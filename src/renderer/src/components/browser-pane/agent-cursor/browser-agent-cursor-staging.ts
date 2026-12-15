import type { BrowserAgentCursorEvent } from '../../../../../shared/browser/automation/browser-agent-activity-contract'

/** Cap how long a pre-activation or early-activity streamed pointer can wait for its matching active snapshot. */
export const PENDING_CURSOR_MAX_AGE_MS = 1200

const MAX_TRACKED_PAGES = 200
const MAX_STAGED_ACTIVITIES_PER_PAGE = 8
const MAX_RETIRED_ACTIVITIES_PER_PAGE = 8

export type StagedCursorPoint = {
  event: BrowserAgentCursorEvent
  at: number
}

type LegacyStagedCursorPoint = StagedCursorPoint & {
  generation: number
}

const retiredActivityIdsByPage = new Map<string, Set<string>>()
const stagedByPageAndId = new Map<string, Map<string, StagedCursorPoint>>()
const stagedLegacyByPage = new Map<string, LegacyStagedCursorPoint>()

function setBoundedMapValue<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
}

export function isRetiredActivityId(browserPageId: string, activityId: string): boolean {
  return retiredActivityIdsByPage.get(browserPageId)?.has(activityId) === true
}

export function retireActivityId(browserPageId: string, activityId: string): void {
  const retired = retiredActivityIdsByPage.get(browserPageId) ?? new Set<string>()
  retired.delete(activityId)
  retired.add(activityId)
  if (retired.size > MAX_RETIRED_ACTIVITIES_PER_PAGE) {
    const oldest = retired.values().next().value
    if (oldest !== undefined) {
      retired.delete(oldest)
    }
  }
  setBoundedMapValue(retiredActivityIdsByPage, browserPageId, retired, MAX_TRACKED_PAGES)
  const staged = stagedByPageAndId.get(browserPageId)
  if (staged) {
    staged.delete(activityId)
    if (staged.size === 0) {
      stagedByPageAndId.delete(browserPageId)
    }
  }
}

export function unretireActivityId(browserPageId: string, activityId: string): void {
  const retired = retiredActivityIdsByPage.get(browserPageId)
  if (!retired) {
    return
  }
  retired.delete(activityId)
  if (retired.size === 0) {
    retiredActivityIdsByPage.delete(browserPageId)
  }
}

export function pruneExpiredStagedForPage(browserPageId: string, now: number): void {
  const staged = stagedByPageAndId.get(browserPageId)
  if (staged) {
    for (const [id, entry] of staged) {
      if (now - entry.at > PENDING_CURSOR_MAX_AGE_MS) {
        staged.delete(id)
      } else {
        break
      }
    }
    if (staged.size === 0) {
      stagedByPageAndId.delete(browserPageId)
    }
  }
  const legacy = stagedLegacyByPage.get(browserPageId)
  if (legacy && now - legacy.at > PENDING_CURSOR_MAX_AGE_MS) {
    stagedLegacyByPage.delete(browserPageId)
  }
}

export function stageActivityCursor(
  browserPageId: string,
  activityId: string,
  event: BrowserAgentCursorEvent,
  at: number
): void {
  if (isRetiredActivityId(browserPageId, activityId)) {
    return
  }
  pruneExpiredStagedForPage(browserPageId, at)
  const byId = stagedByPageAndId.get(browserPageId) ?? new Map<string, StagedCursorPoint>()
  setBoundedMapValue(byId, activityId, { event, at }, MAX_STAGED_ACTIVITIES_PER_PAGE)
  setBoundedMapValue(stagedByPageAndId, browserPageId, byId, MAX_TRACKED_PAGES)
}

export function takeStagedActivityCursor(
  browserPageId: string,
  activityId: string,
  now: number
): StagedCursorPoint | null {
  const byId = stagedByPageAndId.get(browserPageId)
  if (!byId) {
    return null
  }
  const entry = byId.get(activityId)
  byId.delete(activityId)
  pruneExpiredStagedForPage(browserPageId, now)
  if (!entry || now - entry.at > PENDING_CURSOR_MAX_AGE_MS) {
    return null
  }
  return entry
}

export function stageLegacyCursor(
  browserPageId: string,
  event: BrowserAgentCursorEvent,
  generation: number,
  at: number
): void {
  for (const [pageId, candidate] of stagedLegacyByPage) {
    if (at - candidate.at > PENDING_CURSOR_MAX_AGE_MS) {
      stagedLegacyByPage.delete(pageId)
    } else {
      break
    }
  }
  setBoundedMapValue(
    stagedLegacyByPage,
    browserPageId,
    { event, generation, at },
    MAX_TRACKED_PAGES
  )
}

export function takeLegacyCursor(
  browserPageId: string,
  expectedGeneration: number,
  now: number
): StagedCursorPoint | null {
  const entry = stagedLegacyByPage.get(browserPageId)
  stagedLegacyByPage.delete(browserPageId)
  if (
    !entry ||
    entry.event.activityId !== undefined ||
    entry.generation !== expectedGeneration ||
    now - entry.at > PENDING_CURSOR_MAX_AGE_MS
  ) {
    return null
  }
  return { event: entry.event, at: entry.at }
}

export function clearLegacyCursor(browserPageId: string): void {
  stagedLegacyByPage.delete(browserPageId)
}

export function forgetStagedBrowserAgentPage(browserPageId: string): void {
  retiredActivityIdsByPage.delete(browserPageId)
  stagedByPageAndId.delete(browserPageId)
  stagedLegacyByPage.delete(browserPageId)
}

export function hasStagedBrowserAgentCursorState(): boolean {
  return (
    retiredActivityIdsByPage.size > 0 || stagedByPageAndId.size > 0 || stagedLegacyByPage.size > 0
  )
}
