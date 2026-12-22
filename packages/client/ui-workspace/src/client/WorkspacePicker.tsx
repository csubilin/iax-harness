/**
 * Shares directory adoption and error handling across the browser, empty state and picker factory. The
 * directory provider owns selection and folder creation.
 * @see [The reusable Workspace picker](../../README.md#the-reusable-workspace-picker)
 */
import type { ReactElement, ReactNode, Ref, RefObject } from 'react'
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import {
  Button, Checkbox, IconFolderCloseRegular, IconPlusOutlineRegular, Menu, Modal, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  WorkspaceCreateError, WorkspaceId, WorkspaceSnapshot, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceCreateRequest } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { DirectoryFlowOwnerProps, WorkspacePickerFactoryProps, WorkspacePickerProps } from './contract/slots.ts'
import { distinguishingPathSuffixes } from './path-suffix.ts'
import css from './WorkspacePicker.module.css'

const ADD_WORKSPACE = '::add-workspace'
const VISIBLE_WORKSPACE_ROWS = 6

/** Core flow props: the owner supplies popover control and pick semantics. */
export interface WorkspacePickFlowProps {
  /** The standard locale seat, forwarded by whichever slot entry hosts the flow. */
  t: WorkspacePickerProps['t']
  /** Popover visibility (anchor button toggle state, owner-local). */
  open: boolean
  /** The anchor button element — the popover's placement anchor. */
  anchorRef?: RefObject<HTMLElement | null> | undefined
  /** Selector hook over the workspace list (framework standard hook). */
  useWorkspaces: <S>(selector: (state: WorkspaceSnapshot) => S) => S
  /** Adopt a picked host directory as a real Workspace. */
  createWorkspace: (input: WorkspaceCreateRequest) => Promise<WorkspaceView>
  /** Bound occupancy selector hook for this surface's directory-flow hole (empty leaves the surface with no add action). */
  useDirectoryFlow: SnapshotSelectorHook<boolean>
  /** Render this surface's directory-flow hole with the owner conversation (the entry's narrowed renderSlot). */
  renderDirectoryFlow: (owner: DirectoryFlowOwnerProps) => ReactNode
  /** A real Workspace was picked or created. */
  onPick: (workspaceId: WorkspaceId) => void
  /** Close the popover (outside click / Escape / post-pick). */
  onClose: () => void
  /** Report the picking interaction and adoption occupancy. */
  onBusyChange?: (busy: boolean) => void
  /** Lets the surface adopt a directory it obtained outside the directory flow. */
  ref?: Ref<WorkspacePickFlowHandle>
  /** Only offer the add action, hide existing workspaces. */
  addOnly?: boolean
  /** Menu opening direction relative to the anchor. */
  side?: 'bottom' | 'top' | 'right'
  /** Currently active workspace (trailing check in the picker list). */
  selectedId?: WorkspaceId | undefined
}

/** What the surface around a flow can ask of it. */
export interface WorkspacePickFlowHandle {
  /**
   * Adopt a directory the surface obtained outside the directory flow, as a picked directory is adopted: the flow
   * is busy until the Host answers, the surface's `onPick` receives the Workspace, and a failure lands in the
   * folder-error dialog without the retry, which could only reopen the directory flow. One interaction adds a
   * workspace at a time: a call while the directory flow is open or a directory is being adopted is refused.
   * @returns true once the Workspace was picked; false after the failure was shown, and for a refused call, which
   *   changes nothing.
   */
  adopt: (path: string) => Promise<boolean>
}

/**
 * Render the pick menu, directory confirmation, and adoption errors.
 * @param props - owner-controlled flow props.
 * @returns menu + dialog elements.
 */
export function WorkspacePickFlow({
  t,
  open,
  anchorRef,
  useWorkspaces,
  createWorkspace,
  useDirectoryFlow,
  renderDirectoryFlow,
  onPick,
  onClose,
  addOnly = false,
  onBusyChange,
  side = 'bottom',
  selectedId,
  ref,
}: WorkspacePickFlowProps) {
  // Without an owner-provided anchor, the menu remains hidden.
  const absentAnchor = useRef<HTMLElement>(null)
  const workspaceSnapshot = useWorkspaces(state => state)
  const workspaces = workspaceSnapshot.items
  const showSearch = !addOnly && workspaces.length > 1
  const [query, setQuery] = useState('')
  if ((!open || !showSearch) && query !== '') setQuery('')
  const [errorOpen, setErrorOpen] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  // "Choose again" reopens the directory flow, so only a failure of that flow offers it.
  const [errorRetryable, setErrorRetryable] = useState(true)
  const [flowOpen, setFlowOpen] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)
  const [pendingDirectory, setPendingDirectory] = useState<WorkspaceCreateRequest | null>(null)
  // One picking interaction at a time: while the flow is open (native chooser
  // pending, browse dialog up) or its pick is being adopted, every other
  // menu action stays disabled — a late outcome must not race a concurrent
  // selection or adoption.
  const flowBusy = flowOpen || pickingFolder
  useEffect(() => { onBusyChange?.(flowBusy) }, [flowBusy, onBusyChange])
  // Set with the request itself: a second request can arrive before the render that shows the first as busy.
  const adopting = useRef(false)

  // The occupied hole gates the picking affordance: with no composed flow the
  // entry simply is not there (the seam's documented no-flow default). The
  // framework-bound hook keeps occupancy live: flow plugins activate (and
  // HMR-reload) independently of this menu's renders.
  const flowAvailable = useDirectoryFlow(occupied => occupied)
  // An occupant that unloads mid-interaction leaves nobody to cancel: an
  // open flow over an empty hole withdraws so the menu actions come back.
  // flowOpen is a dependency because the flow can also OPEN over an already
  // empty hole (Choose again after the occupant unloaded with the error
  // dialog up) — that transition must snap back too, not just occupancy loss.
  useEffect(() => {
    if (flowOpen && !flowAvailable) {
      setFlowOpen(false)
      setPendingDirectory(null)
    }
  }, [flowOpen, flowAvailable])
  const addEntries: MenuEntry[] = flowAvailable
    ? [{ id: ADD_WORKSPACE, label: t('menu.addWorkspace'), icon: <IconPlusOutlineRegular size={16} />, disabled: flowBusy }]
    : []
  // With workspaces listed, the add action pins below the scroll region
  // (divider + always visible); otherwise it IS the menu.
  const pinAdd = !addOnly && workspaces.length > 0
  // The resolved name, not `t`, is the memo dependency: the bound seat keeps
  // its identity across a language switch.
  const defaultWorkspaceName = t('workspace.defaultName')
  const listed = useMemo(() => {
    if (!pinAdd) return []
    const rows = workspaces.map(workspace => ({
      id: workspace.workspaceId,
      title: workspaceDisplayTitle(workspace.title, defaultWorkspaceName),
      path: workspace.path,
    }))
    const suffixes = distinguishingPathSuffixes(rows)
    return rows.map(row => ({ ...row, suffix: suffixes.get(row.id) }))
  }, [pinAdd, workspaces, defaultWorkspaceName])
  const searchIndex = useMemo(() => open && showSearch
    ? new TextSearchIndex(listed, ({ title, path }) => ({ fuzzy: [title], substring: [path] }))
    : undefined, [open, showSearch, listed])
  const matching = searchIndex?.search(query) ?? listed
  const items: MenuEntry[] = pinAdd
    ? matching.map(({ id, title, path, suffix }) => ({
      id,
      // The title gives way first, so the suffix that tells the rows apart
      // stays visible; the native tooltip carries the full path.
      label: suffix === undefined
        ? title
        : (
          <span className={css.disambiguated} title={path}>
            <span className={css.title}>{title}</span>
            {' '}
            <span className={css.pathSuffix}>{suffix}</span>
          </span>
        ),
      icon: <IconFolderCloseRegular size={16} />,
      disabled: flowBusy,
    }))
    : addEntries
  // Nothing listed and nothing to add with (a composition that mounts this
  // package without any directory-picker): an empty popover would claim a
  // choice that does not exist, so the anchor gesture shows nothing at all.
  const menuIsEmpty = !pinAdd && addEntries.length === 0

  const closeModal = useCallback((): void => {
    setErrorOpen(false)
    setModalError(null)
  }, [])

  /**
   * Adopt a directory, busy until the Host answers; a failure lands in the folder-error dialog, where Choose again
   * reopens the flow when the flow picked the directory.
   */
  const adoptDirectory = useCallback((request: WorkspaceCreateRequest, pickedInFlow: boolean): Promise<boolean> => {
    if (adopting.current) return Promise.resolve(false)
    adopting.current = true
    setPickingFolder(true)
    return createWorkspace(request).then((workspace) => {
      setFlowOpen(false)
      onPick(workspace.workspaceId)
      return true
    }).catch((reason: unknown) => {
      const code = reason instanceof Error && reason.name === 'WorkspaceCreateError'
        ? (reason as WorkspaceCreateError).rpcError.code
        : undefined
      if (code === 'workspace/instructions-failed') setModalError(t('folderError.instructionsFailed'))
      else if (code === 'workspace/instructions-denied') setModalError(t('folderError.instructionsDenied'))
      else setModalError(reason instanceof Error ? reason.message : String(reason))
      setErrorRetryable(pickedInFlow)
      setFlowOpen(false)
      setErrorOpen(true)
      return false
    }).finally(() => {
      adopting.current = false
      setPickingFolder(false)
      setPendingDirectory(null)
    })
  }, [createWorkspace, onPick, t])
  useImperativeHandle(ref, () => ({
    adopt: path => flowOpen || adopting.current ? Promise.resolve(false) : adoptDirectory({ path }, false),
  }))

  const openDirectoryFlow = useCallback((): void => {
    onClose()
    setErrorOpen(false)
    setModalError(null)
    setFlowOpen(true)
  }, [onClose])

  const cancelDirectoryFlow = useCallback((): void => {
    if (adopting.current) return
    setPendingDirectory(null)
    setFlowOpen(false)
  }, [])
  const confirmDirectory = useCallback((): void => {
    if (pendingDirectory !== null) void adoptDirectory(pendingDirectory, true)
  }, [adoptDirectory, pendingDirectory])
  const changeInstructionSetup = useCallback((initializeInstructions: boolean): void => {
    setPendingDirectory((current) => {
      if (current === null) return null
      return { path: current.path, initializeInstructions }
    })
  }, [])

  // A menu exists to disambiguate between targets. With no workspaces listed
  // and the add action the only entry left, the anchor gesture IS that action:
  // a one-row popover would cost a click and offer nothing to choose between.
  // The owner's open request is consumed the same way selecting the entry
  // would consume it (close the popover, raise the flow). An empty list is
  // only final once the baseline lands — until then the menu stays up with its
  // loading status instead of jumping into a flow the arriving list would have
  // made unnecessary; the add-only surface lists nothing and never waits.
  const listSettled = addOnly || workspaceSnapshot.phase === 'ready'
  const addIsTheOnlyEntry = !pinAdd && listSettled && addEntries.length === 1
  // `flowBusy` gates this exactly as it disables the equivalent menu entry: a
  // pick still being adopted owns the surface until it settles.
  useEffect(() => {
    if (open && addIsTheOnlyEntry && !flowBusy) openDirectoryFlow()
  }, [open, addIsTheOnlyEntry, flowBusy, openDirectoryFlow])

  /** Owner side of the flow conversation: adopt keeps the flow open (busy) until the Host answers. */
  const flowOwner: DirectoryFlowOwnerProps = {
    open: flowOpen,
    busy: pickingFolder,
    onPicked: (path, initializeInstructions) => {
      void adoptDirectory(initializeInstructions === true ? { path, initializeInstructions } : { path }, true)
    },
    onPickedForConfirmation: (path) => { setPendingDirectory({ path }) },
    onCancel: cancelDirectoryFlow,
    onError: (message) => {
      setFlowOpen(false)
      setPendingDirectory(null)
      setModalError(message)
      setErrorRetryable(true)
      setErrorOpen(true)
    },
  }

  const handleSelect = useCallback((id: string): void => {
    if (id === ADD_WORKSPACE) {
      openDirectoryFlow()
      return
    }
    onPick(id as WorkspaceId)
  }, [onPick, openDirectoryFlow])

  return (
    <>
      <Menu
        open={open && !addIsTheOnlyEntry && !menuIsEmpty}
        anchor={null}
        items={items}
        {...pinAdd ? { footer: addEntries } : {}}
        search={showSearch ? {
          label: t('picker.search'),
          value: query,
          onChange: setQuery,
          emptyMessage: t('picker.noResults'),
          skipAutoFocusOnTouch: true,
        } : undefined}
        maxVisibleRows={pinAdd ? VISIBLE_WORKSPACE_ROWS : undefined}
        selectedId={selectedId}
        onSelect={handleSelect}
        onClose={onClose}
        side={side}
        portal
        anchorRef={anchorRef ?? absentAnchor}
      />
      {open && !addIsTheOnlyEntry && !menuIsEmpty && workspaceSnapshot.phase === 'pending' && <div className={css.menuStatus} role="status">{t('picker.loading')}</div>}
      {renderDirectoryFlow(flowOwner)}
      {pendingDirectory !== null && (
        <Modal
          open={flowOpen}
          onClose={cancelDirectoryFlow}
          closeLabel={t('close')}
          title={t('workspace.add')}
          footer={(
            <>
              <Button variant="outline" className={css.modalAction} disabled={pickingFolder} onClick={cancelDirectoryFlow}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                className={css.modalAction}
                disabled={pickingFolder}
                onClick={confirmDirectory}
              >
                {t('workspace.add')}
              </Button>
            </>
          )}
        >
          <p className={css.confirmPath}>{pendingDirectory.path}</p>
          <Checkbox
            checked={pendingDirectory.initializeInstructions === true}
            onChange={changeInstructionSetup}
            disabled={pickingFolder}
            label={t('folderSetup.instructions')}
            modalAutofocus
          />
        </Modal>
      )}
      <Modal
        open={errorOpen}
        onClose={closeModal}
        closeLabel={t('close')}
        title={t('folderError.title')}
        footer={(
          <>
            <Button variant="outline" className={css.modalAction} onClick={closeModal}>{t('cancel')}</Button>
            {/* Retrying needs an occupant to serve the flow; without one the
              * button would open a flow nobody can answer or cancel. */}
            {errorRetryable && (
              <Button variant="primary" className={css.modalAction} disabled={!flowAvailable} onClick={openDirectoryFlow}>{t('folderError.retry')}</Button>
            )}
          </>
        )}
      >
        <div className={css.modalError} role="alert">{modalError}</div>
      </Modal>
    </>
  )
}

/**
 * The flow inputs both picker surfaces forward unchanged; each surface
 * supplies only the render function of its own directory-flow hole.
 */
type PickerSurfaceProps = Pick<
  WorkspacePickFlowProps,
  't' | 'open' | 'anchorRef' | 'useWorkspaces' | 'createWorkspace' | 'useDirectoryFlow' | 'selectedId' | 'onPick' | 'onClose'
>

function surfaceFlow(
  { t, open, anchorRef, useWorkspaces, createWorkspace, useDirectoryFlow, selectedId, onPick, onClose }: PickerSurfaceProps,
  renderDirectoryFlow: WorkspacePickFlowProps['renderDirectoryFlow'],
): ReactElement {
  return (
    <WorkspacePickFlow
      t={t}
      open={open}
      anchorRef={anchorRef}
      useWorkspaces={useWorkspaces}
      createWorkspace={createWorkspace}
      useDirectoryFlow={useDirectoryFlow}
      renderDirectoryFlow={renderDirectoryFlow}
      selectedId={selectedId}
      onPick={onPick}
      onClose={onClose}
    />
  )
}

/**
 * The conversation empty-state registration: adapts the owner share to the
 * core flow (all state and semantics live in the flow / the owner).
 * @param props - empty-state slot props (owner share + injected creation callback).
 * @returns the flow element.
 */
export function WorkspacePicker(props: WorkspacePickerProps) {
  const { renderSlot } = props
  return surfaceFlow(props, owner => renderSlot('conversation.hero.workspace.directoryFlow', owner))
}

/**
 * The `workspace.picker` Factory definition: the same flow for another
 * plugin's surface, under the Factory's own directory-flow hole.
 * @param props - caller input, injected creation share, and the locale seat.
 * @returns the flow element.
 */
export function WorkspacePickerFactory(props: WorkspacePickerFactoryProps) {
  const { renderSlot } = props
  return surfaceFlow(props, owner => renderSlot('workspace.picker.directoryFlow', owner))
}
