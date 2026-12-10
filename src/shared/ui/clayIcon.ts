// Cell order in the locally bundled 4 × 4 Foxtranslate artwork.
const cells = {
  general: 0, text: 1, style: 2, interaction: 3,
  video: 4, hotkeys: 5, files: 6, review: 7,
  experts: 8, settings: 9, reading: 11, engine: 12, copy: 13, bookmark: 14, privacy: 15,
} as const

export type ClayIcon = keyof typeof cells

export function clayIcon(name: ClayIcon): HTMLElement {
  const icon = document.createElement('span')
  icon.className = 'tv-clay-icon'
  icon.setAttribute('aria-hidden', 'true')
  const cell = cells[name]
  // Set the source from the extension context, as for the floating button icon.
  const sprite = document.createElement('img')
  sprite.alt = ''
  sprite.draggable = false
  sprite.style.left = `${-(cell % 4) * 100}%`
  sprite.style.top = `${-Math.floor(cell / 4) * 100}%`
  sprite.src = chrome.runtime.getURL('icons/ui-clay.webp')
  icon.append(sprite)
  return icon
}
