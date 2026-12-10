import { mountFiles } from './view'

export { __getStateForTest, PE_MAX_SEGMENTS } from './view'

const app = typeof document !== 'undefined' ? document.getElementById('app') : null
if (app) void mountFiles(app)
