import assert from 'node:assert/strict'
import { readFile, readdir, access } from 'node:fs/promises'
const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'))
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
assert.equal(manifest.version, pkg.version, 'Package and manifest versions must agree')
assert.equal(pkg.name, 'foxtranslate')
assert.equal(manifest.default_locale, 'en')
assert.equal(manifest.minimum_chrome_version, '140')
assert.deepEqual((await readdir('dist/_locales')).sort(), ['en', 'zh_CN'])
const en = JSON.parse(await readFile('dist/_locales/en/messages.json', 'utf8'))
assert.ok(en.extName.message.includes('Foxtranslate'))
for (const page of ['popup', 'options', 'onboarding', 'text', 'files', 'review', 'privacy']) await access('dist/' + page + '.html')
for (const script of manifest.content_scripts.flatMap(item => item.js)) await access('dist/' + script)
for (const css of manifest.content_scripts.flatMap(item => item.css ?? [])) await access('dist/' + css)
const clay = await readFile('dist/icons/ui-clay.webp')
assert.equal(clay.toString('ascii', 8, 12), 'WEBP')
assert.ok(manifest.web_accessible_resources.some(item => item.resources.includes('icons/ui-clay.webp')))
assert.ok(manifest.content_scripts.some(item => item.world === 'MAIN' && item.js.includes('youtube-bridge.js')))
// Check the actual package, including files copied from public/ outside Vite's graph.
const legacyPdfCode = /NullProtoObjectVia(?:ActiveX|IFrame)|ActiveXObject|document\.F\s*=\s*Object/
const scripts = (await readdir('dist', { recursive: true })).filter(path => /\.m?js$/.test(path))
const flagged = []
for (const path of scripts) {
  if (legacyPdfCode.test(await readFile('dist/' + path, 'utf8'))) flagged.push(path)
}
assert.deepEqual(flagged, [], 'Legacy IE compatibility code in the extension package')
assert.ok(!scripts.includes('pdf.worker.min.js'), 'Remove the obsolete PDF worker')
await access('dist/pdf.worker.js')
for (const [name, source] of [
  ['pdf.worker.mjs', 'node_modules/pdfjs-dist/build/pdf.worker.mjs'],
  ['pdfCompatibility.js', 'src/files/pdfCompatibility.js'],
]) {
  const packaged = await readFile('dist/pdfjs/' + name)
  assert.ok(packaged.equals(await readFile(source)), 'Unexpected PDF asset: ' + name)
}
console.log(`Verified Foxtranslate package, PDF assets and ${scripts.length} scripts`)
