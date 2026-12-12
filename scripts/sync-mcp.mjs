// Build the pinned core in a sibling checkout. Never fetch or install at runtime.
import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const revision = '3abc6c29cac07509c4a908bcd257b9c71464813c'
const cwd = path.resolve(process.argv[2] || '../antigravity-plugin-local-orchestrator')
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
if (git('rev-parse', 'HEAD') !== revision || git('status', '--porcelain')) {
  throw Error('Use a clean antigravity-plugin-local-orchestrator checkout at ' + revision)
}
for (const args of [['ci', '--ignore-scripts'], ['run', 'build']]) {
  execFileSync('npm', args, { cwd, stdio: 'inherit' })
}
copyFileSync(path.join(cwd, 'dist/dsh.cjs'), fileURLToPath(new URL('../src/mcp.cjs', import.meta.url)))
