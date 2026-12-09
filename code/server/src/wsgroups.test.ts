// 跑：cd code/server && npm test。项目分组：仓库所属怎么认、自动分组只管没分组的、一个的不成组
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { list, ownerOf, suggest } from './wsgroups.ts'

const W = (id: string, repo: string, group?: string) => ({ id, name: id, repo, group }) as any

test('仓库所属：https / ssh 都认，云效开头的组织编号跳过', () => {
  assert.equal(ownerOf('https://github.com/yimaworks/opero.git'), 'yimaworks')
  assert.equal(ownerOf('git@github.com:acme/shop.git'), 'acme')
  assert.equal(ownerOf('https://codeup.aliyun.com/66374b3551a00cba2db1d240/AI/opero.git'), 'AI')
  assert.equal(ownerOf('https://gitlab.com/acme/team/api.git'), 'acme')
  assert.equal(ownerOf('opero'), '')
})

test('自动分组：只管没分组的，同一所属 2 个以上才成组，已有同名分组的 1 个也并进去', () => {
  const ws = [W('a', 'https://github.com/acme/a'), W('b', 'https://github.com/acme/b'), W('c', 'https://github.com/solo/c'),
    W('d', 'https://github.com/old/d', 'old'), W('e', 'https://github.com/old/e')]
  assert.deepEqual(suggest(ws).map((g) => [g.group, g.projects.map((p) => p.id)]), [['acme', ['a', 'b']], ['old', ['e']]])
  const l = list(ws)
  assert.deepEqual(l.groups.map((g) => g.name), ['old'])
  assert.equal(l.ungrouped.length, 4)
})
