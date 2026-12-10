import { uiCopy } from './interface'
import { clayIcon } from './ui/clayIcon'

const ROUTES = [
  { page: 'text', path: 'text.html' },
  { page: 'files', path: 'files.html' },
  { page: 'review', path: 'review.html' },
  { page: 'settings', path: 'options.html' },
] as const

type AppPage = typeof ROUTES[number]['page']
export type WorkspaceTool = Exclude<AppPage, 'settings'>

export function appNavigation(
  active: AppPage | null,
  lang: string,
  icons = false,
  openTool?: (tool: WorkspaceTool) => void,
): HTMLElement {
  const nav = document.createElement('nav')
  nav.className = icons ? 'fox-nav fox-nav-icons' : 'fox-nav'
  nav.setAttribute('aria-label', 'Foxtranslate')
  for (const { page, path } of ROUTES) {
    const link = document.createElement('a')
    const label = uiCopy(page, lang)
    link.href = chrome.runtime.getURL(path)
    link.dataset.destination = page
    if (icons) {
      link.title = label
      link.setAttribute('aria-label', label)
      link.append(clayIcon(page))
    } else {
      link.textContent = label
    }
    if (page === active) link.setAttribute('aria-current', 'page')
    if (openTool && page !== 'settings') {
      link.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        openTool(page)
      })
    }
    link.rel = 'noopener noreferrer'
    nav.append(link)
  }
  return nav
}

export function appSidebar(active: AppPage | 'privacy', lang: string): HTMLElement {
  const sidebar = document.createElement('aside')
  sidebar.className = 'fox-sidebar'
  const brand = document.createElement('a')
  brand.className = 'fox-brand'
  brand.href = 'https://foxmori.com'
  brand.target = '_blank'
  brand.rel = 'noopener noreferrer'
  const logo = document.createElement('img')
  logo.src = chrome.runtime.getURL('icons/icon48.png')
  logo.alt = ''
  logo.width = logo.height = 36
  const name = document.createElement('span')
  name.textContent = 'Foxtranslate'
  brand.append(logo, name)
  const help = document.createElement('a')
  help.className = 'fox-help'
  help.href = chrome.runtime.getURL('onboarding.html')
  help.target = '_blank'
  help.rel = 'noopener noreferrer'
  help.textContent = uiCopy('guide', lang)
  sidebar.append(brand, appNavigation(active === 'privacy' ? null : active, lang), help)
  return sidebar
}
