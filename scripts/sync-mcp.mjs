// Build the pinned core in a sibling checkout. Never fetch or install at runtime.
import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const revision = '2fbdc3b6a3c825dced6af21473f9fb2d83cfb056'
const cwd = path.resolve(process.argv[2] || '../antigravity-plugin-local-orchestrator')
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
if (git('rev-parse', 'HEAD') !== revision || git('status', '--porcelain')) {
  throw Error('Use a clean antigravity-plugin-local-orchestrator checkout at ' + revision)
}
for (const args of [['ci', '--ignore-scripts'], ['run', 'build']]) {
  execFileSync('npm', args, { cwd, stdio: 'inherit' })
}
copyFileSync(path.join(cwd, 'dist/dsh.cjs'), fileURLToPath(new URL('../src/mcp.cjs', import.meta.url)))
