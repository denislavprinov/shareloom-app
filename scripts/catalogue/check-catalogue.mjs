// Re-verifies every catalogue entry against Hugging Face; Plan 4 runs it before a release. One token-less HEAD
// per ggufUrl: the redirect's x-linked-etag (the file's sha256) and x-linked-size must match the entry. Never the
// CDN `etag`: that is a Xet hash. Exits 1 on any mismatch or failed request.
import models from '../../src/catalogue/models.json' with { type: 'json' };

// The catalogue's sizeGB: decimal GB, to 0.1.
const sizeGBOf = (bytes) => Math.round(bytes / 1e8) / 10;

async function problemsWith(model) {
  const res = await fetch(model.ggufUrl, { method: 'HEAD', redirect: 'manual' });
  if (res.status >= 400) return [`HEAD failed (${res.status})`];
  const etag = res.headers.get('x-linked-etag')?.replaceAll('"', '');
  const size = Number(res.headers.get('x-linked-size'));
  const problems = [];
  if (etag !== model.sha256) problems.push(`sha256 ${model.sha256}, x-linked-etag ${etag ?? 'missing'}`);
  if (!Number.isFinite(size) || size <= 0) problems.push('x-linked-size missing');
  else if (sizeGBOf(size) !== model.sizeGB) problems.push(`sizeGB ${model.sizeGB}, x-linked-size ${size} (${sizeGBOf(size)} GB)`);
  return problems;
}

let verified = 0;
for (const model of models) {
  const problems = await problemsWith(model).catch((e) => [`HEAD failed: ${e.message}`]);
  if (problems.length === 0) verified += 1;
  console.log(problems.length === 0 ? `ok ${model.id}` : `mismatch ${model.id}: ${problems.join('; ')}`);
}
console.log(`${verified} of ${models.length} verified`);
if (verified !== models.length) process.exit(1);
