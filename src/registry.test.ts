import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { messages } from './messages.js'
import { apply, Config, ProjectRegistry, type ProjectEntry } from './index.js'

function project(overrides: Partial<ProjectEntry> = {}): ProjectEntry {
  return {
    id: 'mobile', description: '客户端', stack: ['TypeScript'],
    nodeId: 'laptop', workspace: '/srv/projects/mobile', principals: ['alice'],
    permissions: ['read', 'edit'],
    gitRemote: 'https://token:secret@git.example.test/team/mobile.git?password=secret#fragment',
    ...overrides,
  }
}

test('query exposes permitted metadata and strips private routing, ACL and credentials', () => {
  const registry = new ProjectRegistry([
    project(), project({ id: 'private', principals: ['bob'] }),
  ])
  assert.deepEqual(registry.query('alice', '客户端 TYPEScript'), [{
    id: 'mobile', description: '客户端', stack: ['TypeScript'], nodeId: 'laptop',
    gitRemote: 'https://git.example.test/team/mobile.git', permissions: ['read', 'edit'],
  }])
  assert.deepEqual(registry.query('alice', '/srv'), [])
  assert.deepEqual(registry.query('alice', 'secret'), [])
  assert.deepEqual(registry.query('alice', 'private'), [])
  assert.deepEqual(registry.query('nobody'), [])
  for (const id of ['private', 'missing']) {
    assert.throws(() => registry.resolve('alice', id), { message: messages.unavailable })
  }
  assert.equal(registry.resolve('alice', 'mobile').workspace, '/srv/projects/mobile')
})

test('input and returned snapshots cannot mutate the permissions, ACL or index', () => {
  const row = project()
  const registry = new ProjectRegistry([row])
  row.workspace = '/elsewhere'
  row.permissions.push('bash')
  ;(row.principals as string[]).push('mallory')
  registry.query('alice')[0].permissions.push('bash')
  registry.resolve('alice', 'mobile').stack.length = 0
  assert.deepEqual(registry.query('mallory'), [])
  assert.deepEqual(registry.query('alice')[0].permissions, ['read', 'edit'])
  assert.deepEqual(registry.query('alice')[0].stack, ['TypeScript'])
  assert.equal(registry.resolve('alice', 'mobile').workspace, '/srv/projects/mobile')
})

test('validates node-local path, duplicate ids, explicit ACLs and remote formats', () => {
  const registry = new ProjectRegistry([
    project({ workspace: 'D:\\users\\repo', gitRemote: 'git@git.example.test:team/repo.git', principals: '*' }),
  ])
  assert.equal(registry.resolve('bob', 'mobile').workspace, 'D:\\users\\repo')
  assert.equal(registry.query('bob')[0].gitRemote, 'ssh://git.example.test/team/repo.git')
  assert.deepEqual(registry.query(''), [])
  for (const bad of [
    { workspace: '../repo' }, { workspace: 'C:dir' }, { gitRemote: '/etc/private' },
    { gitRemote: 'file:///etc/private' }, { principals: undefined }, { permissions: undefined },
  ]) {
    assert.throws(() => new ProjectRegistry([project(bad)]))
  }
  assert.throws(() => new ProjectRegistry([project(), project()]))
})

test('Cordis service serves a persistent catalog snapshot after reload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-registry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'catalog.json')
  await writeFile(file, JSON.stringify([project()]))
  const ctx = new Context()
  await apply(ctx, { catalogFile: file })
  assert.equal(ctx.prismRegistry.resolve('alice', 'mobile').workspace, '/srv/projects/mobile')
  await writeFile(file, JSON.stringify([project({ principals: [] })]))
  const next = new Context()
  await apply(next, { catalogFile: file })
  assert.deepEqual(next.prismRegistry.query('alice'), [])
  await assert.rejects(apply(new Context(), { catalogFile: file, projects: [] }))
})

test('DSH workspace snapshots expose live names and retain explicit project boundaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-registry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const reservedPath = await realpath(dir)
  const native = { id: 'native-1', path: join(dir, 'native'), title: 'Workspace One' }
  const reserved = { id: 'native-2', path: reservedPath, title: 'Restricted Workspace' }
  let workspaces = [native, reserved]
  const registry = new ProjectRegistry([
    project({ id: 'restricted', workspace: reservedPath, principals: ['alice'] }),
  ], () => ({ nodeId: 'laptop', list: () => workspaces }))
  const owner = 'web:owner'
  const im = 'im:' + JSON.stringify(['telegram', 'chat', 'user'])

  assert.deepEqual(registry.query(owner, 'workspace one'), [{
    id: native.id, description: native.title, nodeId: 'laptop', stack: [],
    permissions: ['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'bash'],
  }])
  assert.deepEqual(registry.query(im).map(project => project.id), [native.id])
  assert.deepEqual(registry.query('alice').map(project => project.id), ['restricted'])
  assert.deepEqual(registry.query(''), [])
  assert.equal(registry.resolve(owner, native.id).workspaceId, native.id)
  assert.equal(registry.resolve(owner, native.id).workspace, native.path)
  assert.throws(() => registry.resolve(owner, reserved.id), { message: messages.unavailable })
  assert.throws(() => registry.resolve(owner, native.id, 'configured'), { message: messages.unavailable })
  assert.equal(registry.resolve('alice', 'restricted', 'configured').workspace, reservedPath)

  workspaces = [{ ...native, title: 'Renamed Workspace' }]
  assert.equal(registry.query(owner)[0].description, 'Renamed Workspace')
  workspaces = []
  assert.deepEqual(registry.query(owner), [])
  assert.throws(() => registry.resolve(owner, native.id), { message: messages.unavailable })
})

test('a legacy profile override keeps native discovery unless a project source or opt-out is configured', async () => {
  const workspace = { id: 'native', title: 'DSH Workspace', path: '/fixtures/workspace' }
  const legacy = { managedProjects: [project({ principals: ['web:owner'] })] }
  const cases = [
    { raw: legacy, expected: [workspace.id] },
    { raw: { ...legacy, useHostWorkspaces: false }, expected: [] },
    { raw: { projects: [] }, expected: [] },
    { raw: { projects: [], useHostWorkspaces: true }, expected: [workspace.id] },
  ]
  for (const { raw, expected } of cases) {
    const ctx = new Context()
    ctx.provide('dshMesh', { nodeId: 'local' })
    ctx.provide('workspaceRegistry', { list: () => [workspace] })
    await apply(ctx, Config(raw))
    assert.deepEqual(ctx.prismRegistry.query('web:owner').map(entry => entry.id), expected)
  }
})
