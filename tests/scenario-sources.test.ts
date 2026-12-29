import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SCENARIO_SOURCES } from '@/lib/scenario-sources'
import { listScenarios } from '@/lib/scenarios'

describe('embedded scenario sources', () => {
  it('matches docs/test-scenarios', () => {
    const dir = join(process.cwd(), 'docs', 'test-scenarios')
    const files = readdirSync(dir).filter((f) => f.endsWith('.md'))
    expect(Object.keys(SCENARIO_SOURCES).sort()).toEqual(files.map((f) => f.replace(/\.md$/, '')).sort())
    for (const file of files) {
      const slug = file.replace(/\.md$/, '')
      expect(SCENARIO_SOURCES[slug]).toBe(readFileSync(join(dir, file), 'utf8'))
    }
  })

  it('lists scenarios', () => {
    expect(listScenarios().map((s) => s.slug)).toEqual(expect.arrayContaining(Object.keys(SCENARIO_SOURCES)))
  })
})
