import { Terminal } from '@xterm/headless'
import { expect, it, onTestFinished, vi } from 'vitest'
import { getTerminalWebglAddonConstructor } from '@/lib/pane-manager/terminal-rendering/terminal-webgl-addon-loader'
import { setFitOverride } from '@/lib/pane-manager/terminal-fit/mobile-fit-overrides'
import { createTerminalStructuralReplayCoordinator } from '@/lib/pane-manager/terminal-replay/terminal-structural-replay-coordinator'
import type { ConnectPanePtySession } from './connect-pane-pty-session'
import { runStructuralReattachAfterWebgl } from './deferred-webgl-connect-wait'

vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }))
vi.mock('@/lib/pane-manager/terminal-rendering/pane-webgl-renderer', () => ({
  isPaneAwaitingWebglAddon: () => true
}))

it('restores a snapshot immediately but aligns unsized ANSI before cursor writes', async () => {
  const terminal = new Terminal({ cols: 98, rows: 24, allowProposedApi: true })
  onTestFinished(() => terminal.dispose())
  const fitAddon = {
    proposeDimensions: () => ({ cols: getTerminalWebglAddonConstructor() ? 100 : 98, rows: 24 })
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the replay gate uses only the pane grid, wait lifecycle and serialized apply callback.
  const session = {
    pane: { terminal, fitAddon },
    disposed: false,
    waitTeardowns: [],
    transportConnectInFlightSince: null,
    structuralReplayCoordinator: { run: (apply: () => Promise<void>) => apply() }
  } as unknown as ConnectPanePtySession
  const payload = { isCurrentReattachPayload: () => true, prefetchedParkModelSnapshot: null }
  const replay = '\x1b[1;99HA\x1b[1;100HB'
  const restored = () => Promise.resolve()
  let snapshotApplied = false
  const snapshot = runStructuralReattachAfterWebgl(
    session,
    {
      ...payload,
      connectResult: { id: 'pty', snapshot: 'image', snapshotCols: 100, snapshotRows: 24 }
    },
    async () => {
      snapshotApplied = true
    },
    restored
  )
  expect(snapshotApplied).toBe(true)
  await snapshot
  await runStructuralReattachAfterWebgl(
    session,
    { ...payload, connectResult: { id: 'pty', replay } },
    () => new Promise<void>((resolve) => terminal.write(replay, resolve)),
    restored
  )
  expect(terminal.buffer.active.getLine(0)?.translateToString(true, 98)).toBe('AB')
})

it('preserves the current grid when a queued reattach loses ownership', async () => {
  const terminal = new Terminal({ cols: 100, rows: 30, allowProposedApi: true })
  const coordinator = createTerminalStructuralReplayCoordinator(terminal)
  const ptyId = 'superseded'
  setFitOverride(ptyId, 'mobile-fit', 40, 20)
  onTestFinished(() => {
    setFitOverride(ptyId, 'desktop-fit', 100, 30)
    coordinator.dispose()
    terminal.dispose()
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the owner override supplies dimensions without a mounted pane.
  const session = {
    pane: { terminal },
    structuralReplayCoordinator: coordinator
  } as unknown as ConnectPanePtySession
  let current = true
  const queued = runStructuralReattachAfterWebgl(
    session,
    {
      ptyId,
      connectResult: { id: ptyId, replay: 'old' },
      prefetchedParkModelSnapshot: null,
      isCurrentReattachPayload: () => current
    },
    () => Promise.resolve(),
    () => Promise.resolve()
  )
  current = false
  await queued
  expect([terminal.cols, terminal.rows]).toEqual([100, 30])
})
