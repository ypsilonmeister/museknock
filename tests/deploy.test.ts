import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deploymentTag } from '../scripts/deploy.ts'

test('tags clean deploys with HEAD and marks modified or untracked source', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'museknock-deploy-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

  git('init', '--quiet')
  const source = join(cwd, 'worker.ts')
  writeFileSync(source, 'original')
  git('add', 'worker.ts')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'Fixture')
  const head = git('rev-parse', 'HEAD')
  assert.equal(deploymentTag(cwd, 'a'.repeat(40)), head)

  writeFileSync(source, 'modified')
  assert.equal(deploymentTag(cwd), `${head}-dirty`)
  git('restore', 'worker.ts')
  writeFileSync(join(cwd, 'untracked.ts'), 'untracked')
  assert.equal(deploymentTag(cwd), `${head}-dirty`)
})

test('uses a full Workers Builds commit SHA when Git metadata is unavailable', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'museknock-deploy-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const commit = 'a'.repeat(40)
  assert.equal(deploymentTag(cwd, commit), commit)
  assert.equal(deploymentTag(cwd, 'abc123'), undefined)
  assert.equal(deploymentTag(cwd), undefined)
})
