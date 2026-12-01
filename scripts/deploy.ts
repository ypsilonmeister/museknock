import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function deploymentTag(
  cwd: string,
  workersBuildSha?: string,
): string | undefined {
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8' })
  if (head.status !== 0) {
    return workersBuildSha && /^[0-9a-f]{40}$/.test(workersBuildSha) ? workersBuildSha : undefined
  }

  const sha = head.stdout.trim()
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd, encoding: 'utf8' })
  if (status.status !== 0) return undefined
  return status.stdout ? `${sha}-dirty` : sha
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const require = createRequire(import.meta.url)
  const wrangler = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js')
  const tag = deploymentTag(process.cwd(), process.env.WORKERS_CI_COMMIT_SHA)
  if (!tag) console.warn('Could not determine the Worker version tag.')

  const result = spawnSync(process.execPath, [
    wrangler, 'deploy', '--minify',
    ...(tag ? ['--tag', tag] : []),
    ...process.argv.slice(2),
  ], { stdio: 'inherit' })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
}
