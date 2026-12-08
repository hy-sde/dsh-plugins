/**
 * Standalone GenUI artifact runtime: no host, no React. The bootstrap script
 * hands the parsed artifact to {@link GenuiBlockView}; action relays are
 * intentionally absent in exported documents.
 * @module @hy-sde-org/dsh-genui/standalone
 */
import { parseGenuiArtifact } from '../artifact/parse.ts'
import { setLocale } from '../i18n/runtime.ts'
import { GenuiBlockView } from '../native/render.ts'
import './katex-style.ts'
import './bootstrap-types.ts'

/** Mount one exported artifact into `root`; returns its disposer. */
function mount(root: HTMLElement, rawArtifact: unknown): () => void {
  const artifact = parseGenuiArtifact(rawArtifact)
  if (artifact === null) throw new Error('invalid GenUI artifact')
  setLocale(artifact.presentation.locale)
  document.body.toggleAttribute('data-ds-dark-theme', artifact.presentation.theme === 'dark')
  root.replaceChildren()
  const view = new GenuiBlockView(root, {
    spec: artifact.spec,
    sessionId: 'standalone',
    ...artifact.state === undefined ? {} : { initialState: artifact.state },
  })
  return () => {
    view.dispose()
    root.replaceChildren()
  }
}

window.__GenuiStandalone__ = { mount }
