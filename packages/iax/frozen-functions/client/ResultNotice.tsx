import { useState, type CSSProperties, type ReactElement } from 'react'
import { FileTypeIcon } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FrozenFunctionOutputFile, FrozenFunctionResultNotice, Translate } from './types'

/** Short filename for a Host path in either separator spelling. */
function fileName(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const cut = normalized.lastIndexOf('/')
  return cut === -1 ? normalized : normalized.slice(cut + 1)
}

/** Role and directory shown under one result file; the full path stays in the button tooltip. */
function fileDetail(file: FrozenFunctionOutputFile, name: string): string {
  const parts: string[] = []
  if (file.role !== undefined && file.role !== '') parts.push(file.role)
  const shown = (file.relative ?? file.path).replace(/\\/g, '/')
  const directory = shown.endsWith(`/${name}`) ? shown.slice(0, shown.length - name.length - 1) : shown
  if (directory !== '' && directory !== name) parts.push(directory)
  return parts.join(' · ')
}

/**
 * Result panel above the composer: the run summary, any files the run produced
 * (click to open), and the full result one disclosure away.
 * @param props - the completed result, locale seat, dismiss and open callbacks.
 * @returns the result notice above the launcher dock.
 */
export function FrozenFunctionResultNoticeView({ notice, t, onDismiss, onOpenFile }: {
  readonly notice: FrozenFunctionResultNotice
  readonly t: Translate
  readonly onDismiss: () => void
  readonly onOpenFile: (file: FrozenFunctionOutputFile) => Promise<void>
}): ReactElement {
  const [failedPath, setFailedPath] = useState<string | null>(null)
  const icon = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(notice.iconSvg)}`
  return (
    <>
      <style>{RESULT_CSS}</style>
      <section style={ROOT} aria-label={t('resultRowTitle')} data-testid="frozen-function-result-notice">
        <div style={CARD}>
          <div style={HEADER}>
            <img src={icon} width={14} height={14} alt="" style={ICON} />
            <span style={TITLE}>{notice.title}</span>
            <span style={SEP} aria-hidden />
            <span style={SUMMARY}>{notice.summary}</span>
            <button type="button" style={DISMISS} aria-label={t('close')} title={t('close')} onClick={onDismiss}>
              ×
            </button>
          </div>
          {notice.files.length > 0 && (
            <div style={FILES}>
              <div style={FILES_TITLE}>{t('resultFilesTitle', { count: notice.files.length })}</div>
              {notice.files.map((file) => {
                const name = fileName(file.path)
                const detail = fileDetail(file, name)
                return (
                  <button
                    key={file.path}
                    type="button"
                    className="iax-frozen-function-file"
                    style={FILE_ROW}
                    title={file.path}
                    aria-label={t('openFileAria', { name })}
                    onClick={() => {
                      setFailedPath(null)
                      void onOpenFile(file).catch(() => { setFailedPath(file.path) })
                    }}
                  >
                    <span style={FILE_ICON}><FileTypeIcon path={file.path} size={16} /></span>
                    <span style={FILE_BODY}>
                      <span style={FILE_NAME}>{name}</span>
                      {detail !== '' && <span style={FILE_DETAIL}>{detail}</span>}
                    </span>
                    <span style={OPEN_LABEL}>{t('openFile')}</span>
                  </button>
                )
              })}
            </div>
          )}
          {failedPath !== null && <div role="alert">{t('openFileFailed', { path: failedPath })}</div>}
          <details style={DETAILS}>
            <summary style={DETAILS_SUMMARY}>{t('resultDetails')}</summary>
            <pre style={PRE}>{notice.text}</pre>
          </details>
        </div>
      </section>
    </>
  )
}

const RESULT_CSS = '.iax-frozen-function-file:hover { background: var(--dsw-alias-interactive-bg-hover); }'

/* Same width contract as the todo/queue docks above the composer card. */
const ROOT: CSSProperties = {
  boxSizing: 'border-box', flex: 'none', margin: '0 auto',
  width: 'calc(100% - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
  maxWidth: 'calc(var(--dsh-composer-card-max-width, 720px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
  padding: '0 var(--dsh-composer-dock-inset, 0px)',
}
const CARD: CSSProperties = {
  boxSizing: 'border-box', width: '100%', padding: '6px 10px', borderRadius: 'var(--dsw-radius-lg, 12px)',
  border: '0.5px solid var(--dsw-alias-border-l1, #e4e7ec)',
  background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, #ffffff))',
  backdropFilter: 'var(--dsw-menu-backdrop-filter, none)',
}
const HEADER: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, minHeight: 24 }
const ICON: CSSProperties = { display: 'block', flex: 'none', borderRadius: 4 }
const TITLE: CSSProperties = {
  flex: 'none', maxWidth: '50%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  fontSize: 13, lineHeight: '24px', color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const SEP: CSSProperties = {
  flex: 'none', width: 2, height: 2, margin: '0 2px', borderRadius: 1,
  background: 'var(--dsw-alias-label-caption)',
}
const SUMMARY: CSSProperties = {
  flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  color: 'var(--dsw-alias-label-tertiary, #667085)', fontSize: 13, lineHeight: '24px',
}
const DISMISS: CSSProperties = {
  flex: 'none', width: 24, height: 24, border: 'none', borderRadius: 6, background: 'transparent',
  color: 'var(--dsw-alias-label-tertiary, #667085)', fontSize: 16, lineHeight: '18px', cursor: 'pointer',
}
const FILES: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4, paddingTop: 6,
  borderTop: '0.5px solid var(--dsw-alias-border-l1, #e4e7ec)',
  maxHeight: 'min(28vh, 240px)', overflowY: 'auto',
}
const FILES_TITLE: CSSProperties = {
  padding: '0 2px', fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const FILE_ROW: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0, boxSizing: 'border-box',
  padding: '5px 6px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l1, #e4e7ec)',
  background: 'transparent', color: 'inherit', cursor: 'pointer', textAlign: 'left',
}
const FILE_ICON: CSSProperties = { display: 'inline-flex', flex: 'none', alignItems: 'center' }
const FILE_BODY: CSSProperties = { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }
const FILE_NAME: CSSProperties = {
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  fontSize: 12, lineHeight: '16px', color: 'var(--dsw-alias-label-primary, #1f2328)',
}
const FILE_DETAIL: CSSProperties = {
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  fontSize: 11, lineHeight: '15px', color: 'var(--dsw-alias-label-tertiary, #667085)',
}
const OPEN_LABEL: CSSProperties = {
  flex: 'none', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-brand-primary, #1d5fd0)',
}
const DETAILS: CSSProperties = { marginTop: 4, fontSize: 12 }
const DETAILS_SUMMARY: CSSProperties = { cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #475467)' }
const PRE: CSSProperties = {
  maxHeight: 240, margin: '6px 0 4px', padding: '10px 12px', overflow: 'auto',
  borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l1, #e4e7ec)',
  background: 'var(--dsw-alias-markdown-code-block, #f4f6f8)',
  color: 'var(--dsw-alias-label-primary, #1f2328)', fontSize: 11, lineHeight: '16px',
  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
}
