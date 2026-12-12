import { canonicalJson } from '../lib/canonical-json.mjs';
import { canonicalSha256 } from '../lib/hash.mjs';
import { FORMAT_VERSION } from '../lib/contracts.mjs';
import { MigrationRefusal } from '../lib/refusal.mjs';

const VECTOR_KEYS = new Set(['embedding', 'vector', 'values', 'embedding_vector']);
/**
 * The rows a v4 Worker keeps a vector for, and the vector id it writes for each. The plan holds a job for
 * exactly these and no others, so a complete receipt set means "every vector the Worker would have written
 * exists", nothing more and nothing less. Keep this in step with the `VECTORS.upsert` calls in `src/`:
 *  - entities      `entity-{id}`              (src/legacy-tools/write.ts, entity.ts)
 *  - observations  `obs-{entity_id}-{id}`     (src/legacy-tools/write.ts, http/handlers/observations.ts)
 *  - journals      `journal-{id}`             (src/legacy-tools/write.ts, edit.ts)
 *  - images        `img-{id}`                 (src/legacy-tools/store-image.ts; planned as image jobs below)
 * Dreams (`dream-{id}`) are not migrated from v3.2, and the Worker's own sweep embeds any dream whose
 * vectorized_at is NULL. The Worker writes no vector for identity, threads, context entries, tensions,
 * observation versions or any other table, so they are not planned: a receipt for them would attest work
 * that has no place in the target.
 */
const EMBEDDED_TABLES = new Map([
  ['entities', (row) => `entity-${row.id}`],
  ['observations', (row) => `obs-${row.entity_id}-${row.id}`],
  ['journals', (row) => `journal-${row.id}`],
]);
/** @deprecated kept for callers of 4.2.0; the set of tables the plan embeds. */
const SEARCHABLE_TABLES = new Set(EMBEDDED_TABLES.keys());
function withoutVectors(value) { if (Array.isArray(value)) return value.map(withoutVectors); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !VECTOR_KEYS.has(key)).map(([key, child]) => [key, withoutVectors(child)])); return value; }
function rowId(row, index) { return row.id ?? row.key ?? row.uuid ?? index; }
function contentFor(table, row) { return withoutVectors({ table, row }); }
function jobFor(table, row, index, modality, migrationId, extra = {}) { const targetId = rowId(row, index); const content = contentFor(table, row); const contentHash = canonicalSha256(content); const base = { migration_id: migrationId, target_locator: { table, id: targetId }, modality, content_hash: contentHash, ...extra }; return { job_id: canonicalSha256(base), ...base }; }
export function buildReembedPlan({ rows, members, relational, images = [], migrationId, bundleManifestSha256, compiledPolicySha256 } = {}) {
  if (typeof migrationId !== 'string' || migrationId.length === 0) throw new TypeError('buildReembedPlan requires migrationId.');
  const source = members ?? relational?.members ?? rows ?? {}; const jobs = [];
  for (const [table, values] of Object.entries(source)) { const vectorId = EMBEDDED_TABLES.get(table); if (vectorId && Array.isArray(values)) values.forEach((row, index) => jobs.push(jobFor(table, row, index, 'text', migrationId, { vector_id: vectorId(row) }))); }
  const imageRows = Array.isArray(images) ? images : images?.entries; if (Array.isArray(imageRows)) for (const entry of imageRows) {
    const id = entry.linked_target_ids?.image_id ?? entry.target_id ?? entry.target_key;
    const imageContent = { source_logical_path: entry.source_logical_path, target_key: entry.target_key, ...(entry.expected_sha256 === undefined ? {} : { expected_sha256: entry.expected_sha256 }), ...(entry.expected_size === undefined ? {} : { expected_size: entry.expected_size }), ...(entry.expected_mime === undefined ? {} : { expected_mime: entry.expected_mime }) };
    const imageExtra = { vector_id: `img-${id}`, source_logical_path: entry.source_logical_path, target_key: entry.target_key };
    if (entry.expected_sha256 !== undefined) imageExtra.object_sha256 = entry.expected_sha256;
    if (entry.expected_size !== undefined) imageExtra.object_size = entry.expected_size;
    if (entry.expected_mime !== undefined) imageExtra.object_mime = entry.expected_mime;
    jobs.push(jobFor('images', { id, ...imageContent }, 0, 'image', migrationId, imageExtra));
  }
  jobs.sort((a, b) => a.job_id.localeCompare(b.job_id)); const plan = { format_version: FORMAT_VERSION, plan_type: 'reembed-job-plan', migration_id: migrationId, legacy_vectors_imported: false, searchable_job_count: jobs.length, jobs };
  if (bundleManifestSha256 !== undefined) plan.bundle_manifest_sha256 = bundleManifestSha256; if (compiledPolicySha256 !== undefined) plan.compiled_policy_sha256 = compiledPolicySha256; plan.plan_sha256 = canonicalSha256(plan); return plan;
}
function refuse(summary, details = {}) { return new MigrationRefusal({ code: 'RMIG-E-REEMBED-INCOMPLETE', phase: 'plan-reembed', summary, safe_details: details, report_path: null }); }
function receiptRows(receipts) { return Array.isArray(receipts) ? receipts : receipts?.receipts ?? receipts?.entries ?? []; }
function locatorKey(locator) { return `${locator?.table}:${String(locator?.id)}`; }
function targetHashFor(job, targetRows) { if (!targetRows) return null; const row = targetRows[locatorKey(job.target_locator)] ?? targetRows[job.target_locator?.table]?.find?.((candidate) => String(rowId(candidate, 0)) === String(job.target_locator.id)); return row === undefined ? null : canonicalSha256(contentFor(job.target_locator.table, row)); }
function planHash(plan) { const copy = { ...plan }; delete copy.plan_sha256; return canonicalSha256(copy); }
function exactLocator(left, right) { return left?.table === right?.table && String(left?.id) === String(right?.id); }

/**
 * What the receipts are held to. Re-embedding happens outside this tool, so the receipts can only ever be
 * attested, never observed; what the tool can do is hold them to the configuration the v4 target has. So
 * `expectedModel` (the embedding model the v4 deployment is configured for, which the operator states) and
 * `expectedDimension` (the dimension of the target's own embeddings.embedding column, which validate reads)
 * are required: a receipt set that only agrees with itself on a model and a dimension is refused.
 *
 * An image job's receipt must name the object that was embedded (SHA-256, size, MIME type), and it must be the
 * object that was copied. Where the plan states the object's values (a source that stores them) the receipt is
 * held to those. A v3.2 source stores none, so the job states none, and the receipt is held to the fingerprint
 * of the copy (`imageFingerprints`, by target key, from an image receipt that has passed its own checks). With
 * no such fingerprint an image job cannot be verified, and it is not complete.
 */
export function validateReembedReceipts({ plan, receipts, targetRows, expectedModel, expectedDimension, imageFingerprints, migrationId = plan?.migration_id, bundleManifestSha256 = plan?.bundle_manifest_sha256, compiledPolicySha256 = plan?.compiled_policy_sha256 } = {}) {
  if (typeof expectedModel !== 'string' || expectedModel.length === 0 || !Number.isSafeInteger(expectedDimension) || expectedDimension < 1) throw refuse('Re-embedding receipts can only be checked against the embedding model and dimension the v4 target is configured for; both are required.');
  if (!plan || plan.plan_type !== 'reembed-job-plan' || plan.plan_sha256 !== planHash(plan)) throw refuse('Re-embedding job plan hash is missing or invalid.');
  if (plan.legacy_vectors_imported === true) throw refuse('Legacy vectors are present in the re-embedding plan.');
  const envelope = Array.isArray(receipts) ? {} : receipts ?? {}; const rows = receiptRows(receipts); if (envelope.format_version !== FORMAT_VERSION || !Array.isArray(envelope.receipts)) throw refuse('Re-embedding receipts require a versioned envelope, not a weak JSON list.');
  if (envelope.migration_id !== migrationId) throw refuse('Re-embedding receipt migration identity does not match the requested migration.');
  if (envelope.plan_sha256 !== plan.plan_sha256) throw refuse('Re-embedding receipts are not bound to the exact job plan.');
  if (plan.bundle_manifest_sha256 !== undefined && envelope.bundle_manifest_sha256 !== plan.bundle_manifest_sha256) throw refuse('Re-embedding receipts are not bound to the exact bundle manifest.');
  if (plan.compiled_policy_sha256 !== undefined && envelope.compiled_policy_sha256 !== plan.compiled_policy_sha256) throw refuse('Re-embedding receipts are not bound to the exact compiled policy.');
  if (rows.length !== plan.jobs.length) throw refuse('Re-embedding receipts do not contain the complete job set.', { expected: plan.jobs.length, received: rows.length });
  const byId = new Map(); for (const receipt of rows) { if (!receipt || typeof receipt.job_id !== 'string' || byId.has(receipt.job_id)) throw refuse('Re-embedding receipts contain a duplicate job receipt.'); byId.set(receipt.job_id, receipt); }
  const problems = []; const completed = []; let receiptModel; let receiptDimension;
  for (const job of plan.jobs) {
    const receipt = byId.get(job.job_id); if (!receipt) { problems.push({ job_id: job.job_id, reason: 'missing' }); continue; }
    if (receipt.migration_id !== job.migration_id) problems.push({ job_id: job.job_id, reason: 'migration-mismatch' });
    if (receipt.plan_sha256 !== plan.plan_sha256) problems.push({ job_id: job.job_id, reason: 'plan-mismatch' });
    if (plan.bundle_manifest_sha256 !== undefined && receipt.bundle_manifest_sha256 !== plan.bundle_manifest_sha256) problems.push({ job_id: job.job_id, reason: 'bundle-mismatch' });
    if (plan.compiled_policy_sha256 !== undefined && receipt.compiled_policy_sha256 !== plan.compiled_policy_sha256) problems.push({ job_id: job.job_id, reason: 'policy-mismatch' });
    if (receipt.status !== 'complete' || !exactLocator(receipt.target_locator, job.target_locator)) { problems.push({ job_id: job.job_id, reason: 'status-or-target-locator' }); continue; }
    if (receipt.content_hash !== job.content_hash) problems.push({ job_id: job.job_id, reason: 'content-hash-mismatch' });
    if (job.modality === 'image') {
      const stated = job.object_sha256 !== null && job.object_sha256 !== undefined && job.object_size !== null && job.object_size !== undefined && job.object_mime !== null && job.object_mime !== undefined;
      const object = stated ? { sha256: job.object_sha256, size: Number(job.object_size), mime: job.object_mime } : imageFingerprints?.[job.target_key];
      if (object === undefined) problems.push({ job_id: job.job_id, reason: 'object-binding-unverifiable' });
      else if (typeof object.sha256 !== 'string' || object.sha256.length === 0 || !Number.isSafeInteger(Number(object.size)) || typeof object.mime !== 'string' || receipt.source_logical_path !== job.source_logical_path || receipt.target_key !== job.target_key || receipt.object_sha256 !== object.sha256 || receipt.object_sha256 !== receipt.source_sha256 || Number(receipt.object_size) !== Number(object.size) || String(receipt.object_mime).toLowerCase() !== object.mime.toLowerCase()) problems.push({ job_id: job.job_id, reason: 'object-binding-mismatch' });
    }
    const model = receipt.model ?? receipt.model_id; const dimension = receipt.dimension ?? receipt.vector_dimension;
    if (typeof model !== 'string' || model.length === 0) problems.push({ job_id: job.job_id, reason: 'model-missing' }); else if (receiptModel === undefined) receiptModel = model; else if (receiptModel !== model) problems.push({ job_id: job.job_id, reason: 'model-inconsistent' });
    if (!Number.isSafeInteger(dimension) || dimension < 1) problems.push({ job_id: job.job_id, reason: 'dimension-missing' }); else if (receiptDimension === undefined) receiptDimension = dimension; else if (receiptDimension !== dimension) problems.push({ job_id: job.job_id, reason: 'dimension-inconsistent' });
    if (model !== expectedModel) problems.push({ job_id: job.job_id, reason: 'model-mismatch' }); if (dimension !== expectedDimension) problems.push({ job_id: job.job_id, reason: 'dimension-mismatch' });
    const targetHash = targetHashFor(job, targetRows); if (targetRows && targetHash !== job.content_hash) problems.push({ job_id: job.job_id, reason: targetHash === null ? 'target-row-missing' : 'target-content-changed' });
    completed.push(job.job_id);
  }
  for (const receipt of rows) if (!plan.jobs.some((job) => job.job_id === receipt.job_id)) problems.push({ job_id: receipt.job_id, reason: 'unknown-job' });
  const result = { complete: problems.length === 0, status: problems.length === 0 ? 'complete' : 'incomplete', expected_jobs: plan.jobs.length, completed_jobs: completed.length, problems, receipts_sha256: canonicalSha256(rows) };
  if (!result.complete) throw refuse('Re-embedding receipts do not prove complete, unchanged target content.', { problems: problems.map(({ reason }) => reason) }); return result;
}
export { EMBEDDED_TABLES, SEARCHABLE_TABLES, contentFor, planHash };
export const planReembed = buildReembedPlan;