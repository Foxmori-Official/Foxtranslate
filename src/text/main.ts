import { mountText } from './view'

const shell = document.querySelector<HTMLElement>('.fox-shell')
if (shell) void mountText(shell)
