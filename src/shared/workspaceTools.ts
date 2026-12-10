import type { WorkspaceTool } from './appShell'
import { uiCopy } from './interface'

async function mountTool(
  tool: WorkspaceTool,
  app: HTMLElement,
  shadow: ShadowRoot,
  exitReview: () => void,
): Promise<(() => void) | undefined> {
  function style(css: string): void {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    shadow.adoptedStyleSheets = [sheet]
  }

  switch (tool) {
    case 'text': {
      const [view, css] = await Promise.all([import('../text/view'), import('../text/style.css?inline')])
      style(css.default)
      return view.mountText(app, true)
    }
    case 'files': {
      const [view, css] = await Promise.all([import('../files/view'), import('../files/style.css?inline')])
      style(css.default)
      await view.mountFiles(app, true)
      break
    }
    case 'review': {
      const [view, css] = await Promise.all([import('../review/view'), import('../review/style.css?inline')])
      style(css.default)
      await view.mountReview(app, exitReview)
      return view.resumeReview
    }
  }
}

export function createWorkspaceTools(host: HTMLElement, exitReview: () => void) {
  const panels = new Map<WorkspaceTool, {
    element: HTMLElement
    app: HTMLElement
    ready: ReturnType<typeof mountTool>
  }>()
  let active: WorkspaceTool | null = null

  return async (tool: WorkspaceTool | null): Promise<void> => {
    const reopening = tool !== active && tool !== null && panels.has(tool)
    active = tool
    for (const [name, panel] of panels) panel.element.hidden = name !== tool
    host.hidden = !tool
    if (!tool) return

    let panel = panels.get(tool)
    if (!panel) {
      const element = document.createElement('section')
      element.dataset.tool = tool
      const shadow = element.attachShadow({ mode: 'open' })
      const app = document.createElement('div')
      app.id = 'app'
      app.className = 'workspace-tool'
      app.tabIndex = -1
      shadow.append(app)
      host.append(element)
      app.setAttribute('aria-busy', 'true')
      const ready = mountTool(tool, app, shadow, exitReview)
        .catch(() => {
          app.textContent = uiCopy('toolLoadFailed', document.documentElement.lang)
          return undefined
        })
        .finally(() => app.removeAttribute('aria-busy'))
      panel = { element, app, ready }
      panels.set(tool, panel)
    }
    const resume = await panel.ready
    if (active !== tool) return
    if (reopening) resume?.()
    panel.app.focus({ preventScroll: true })
  }
}
