// 从 node_modules/pdfjs-dist 同步 PDF 运行时资产到 public/（这些第三方资产不入库，构建时自动恢复）
// - 与解析器配套的现代版未压缩 Worker 及其兼容模块
// - cmaps/ → public/pdfjs/cmaps（CJK PDF 文本提取所需）
// - standard_fonts/ → public/pdfjs/standard_fonts
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pdfjsDist = join(root, 'node_modules', 'pdfjs-dist')

if (!existsSync(pdfjsDist)) {
  console.error('pdfjs-dist 未安装，请先执行 npm install')
  process.exit(1)
}

// Vite 复制整个 public 目录，旧构建生成的 Worker 也会被打包。
rmSync(join(root, 'public', 'pdf.worker.min.js'), { force: true })

const jobs = [
  {
    from: join(root, 'src', 'files', 'pdfCompatibility.js'),
    to: join(root, 'public', 'pdfjs', 'pdfCompatibility.js'),
  },
  {
    from: join(pdfjsDist, 'build', 'pdf.worker.mjs'),
    to: join(root, 'public', 'pdfjs', 'pdf.worker.mjs'),
  },
  {
    from: join(pdfjsDist, 'cmaps'),
    to: join(root, 'public', 'pdfjs', 'cmaps'),
  },
  {
    from: join(pdfjsDist, 'standard_fonts'),
    to: join(root, 'public', 'pdfjs', 'standard_fonts'),
  },
]

for (const { from, to } of jobs) {
  if (!existsSync(from)) {
    console.error(`缺少源路径：${from}`)
    process.exit(1)
  }
  mkdirSync(dirname(to), { recursive: true })
  cpSync(from, to, { recursive: true })
  const size = statSync(to).isDirectory() ? 'dir' : `${Math.round(statSync(to).size / 1024)}KB`
  console.log(`synced ${to.replace(root, '.')} (${size})`)
}
