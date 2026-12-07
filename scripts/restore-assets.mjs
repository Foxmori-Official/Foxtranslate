// Binary artwork is stored losslessly as text in the source repository.
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
const directory = fileURLToPath(new URL('../public/engine-icons', import.meta.url))
async function restore(input, output) {
  const encoded = (await readFile(input, 'utf8')).trim()
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) throw new Error('Invalid bundled image: ' + input)
  await writeFile(output, bytes)
}

for (const filename of await readdir(directory)) {
  if (!filename.endsWith('.png.b64')) continue
  await restore(join(directory, filename), join(directory, filename.slice(0, -4)))
}
await restore(new URL('./assets/ui-clay.webp.b64', import.meta.url), new URL('../public/icons/ui-clay.webp', import.meta.url))
