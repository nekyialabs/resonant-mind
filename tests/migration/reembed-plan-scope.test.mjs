import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildReembedPlan, EMBEDDED_TABLES } from '../../scripts/v32-to-v4/external/reembed.mjs';

// #32: the plan must hold a job for every vector a v4 Worker writes, and for nothing else.
describe('re-embedding plan scope (#32)', () => {
  const members = {
    entities: [{ id: 7, name: 'Sam', entity_type: 'person', primary_context: 'default' }],
    people: [{ id: 7, name: 'Sam', kind: 'person' }],
    observations: [{ id: 41, entity_id: 7, content: 'likes tea' }],
    journals: [{ id: 3, content: 'a day' }],
    identity: [{ id: 1, section: 'core', content: 'x', kind: 'core' }],
    threads: [{ id: 'thr-1', content: 'open' }],
    context_entries: [{ id: 'ctx-1', content: 'now' }],
    observation_versions: [{ id: 2, observation_id: 41, content: 'old' }],
    consolidation_groups: [{ id: 5, summary: 's' }],
    tensions: [{ id: 'ten-1', pole_a: 'a', pole_b: 'b' }],
  };
  const images = { entries: [{ source_logical_path: 'images/a.png', target_key: 'images/a.png', linked_target_ids: { image_id: 9 } }] };
  const plan = buildReembedPlan({ members, images, migrationId: 'rmig_scope_01' });
  const byTable = (table) => plan.jobs.filter((job) => job.target_locator.table === table);

  it('plans entities, observations, journals and images, with the vector id the Worker writes', () => {
    expect(byTable('entities').map((job) => job.vector_id)).toEqual(['entity-7']);
    expect(byTable('observations').map((job) => job.vector_id)).toEqual(['obs-7-41']);
    expect(byTable('journals').map((job) => job.vector_id)).toEqual(['journal-3']);
    expect(byTable('images').map((job) => job.vector_id)).toEqual(['img-9']);
    expect(plan.jobs).toHaveLength(4);
  });

  it('plans nothing for tables the Worker does not embed', () => {
    for (const table of ['people', 'identity', 'threads', 'context_entries', 'observation_versions', 'consolidation_groups', 'tensions']) expect(byTable(table)).toEqual([]);
  });

  it('matches the vector ids the Worker upserts in src/', () => {
    const files = [];
    const walk = (dir) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (path.endsWith('.ts')) files.push(path); } };
    walk(join(import.meta.dirname, '../../src'));
    const prefixes = new Set();
    for (const file of files) for (const match of readFileSync(file, 'utf8').matchAll(/VECTORS\.upsert\(\[\{\s*id:\s*(?:`([a-z]+)-\$\{|(\w+))/gu)) if (match[1]) prefixes.add(match[1]);
    // obsId / journalId / imgVectorId variables are built from these same prefixes.
    const planned = new Set([...EMBEDDED_TABLES.values()].map((idFor) => idFor({ id: 1, entity_id: 1 }).split('-')[0]).concat('img'));
    // Dreams are not migrated from v3.2; the Worker's sweep embeds them itself.
    expect([...prefixes].filter((prefix) => prefix !== 'dream').sort()).toEqual([...prefixes].filter((prefix) => planned.has(prefix)).sort());
    for (const prefix of ['entity', 'obs', 'journal', 'img']) expect(planned.has(prefix)).toBe(true);
  });
});
