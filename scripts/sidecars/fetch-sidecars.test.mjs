import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectKept, sidecarName, verifyDigests, verifySha256 } from './fetch-sidecars.mjs';

const lock = JSON.parse(readFileSync(new URL('./sidecars.lock.json', import.meta.url), 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'sidecars-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
function tmpFileWith(text) {
  const file = join(scratch, `f${n++}`);
  writeFileSync(file, text);
  return file;
}

test('selectKept keeps the windows server libraries, not other tools', () => {
  const names = ['llama-server.exe', 'ggml-rpc-server.exe', 'llama-server-impl.dll', 'llama-cli-impl.dll', 'ggml-vulkan.dll',
    'ggml-cpu-haswell.dll', 'llama-bench.exe', 'libomp.dll', 'LICENSE'];
  assert.deepEqual(selectKept(names, lock.keep).sort(), ['LICENSE', 'ggml-cpu-haswell.dll', 'ggml-vulkan.dll', 'libomp.dll', 'llama-server-impl.dll'].sort());
});
test('sidecarName adds the shareloom prefix, triple and .exe', () => {
  assert.equal(sidecarName('ggml-rpc-server', 'x86_64-pc-windows-msvc'), 'shareloom-rpc-server-x86_64-pc-windows-msvc.exe');
  assert.equal(sidecarName('llama-server', 'aarch64-apple-darwin'), 'shareloom-llama-server-aarch64-apple-darwin');
});
test('verifySha256 rejects a mismatch', async () => {
  await assert.rejects(verifySha256(tmpFileWith('abc'), '0'.repeat(64)), /sha256 mismatch/);
});
test('verifySha256 accepts the right digest', async () => {
  await verifySha256(tmpFileWith('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
function outDirWith(names) {
  const dir = join(scratch, `out${n++}`);
  mkdirSync(join(dir, 'lib'), { recursive: true });
  for (const name of ['.gitkeep', ...names]) writeFileSync(join(dir, name), name);
  return dir;
}
test('verifyDigests empties the output dir but .gitkeep on a mismatch, a missing or an extra file', () => {
  const want = { a: '1', 'lib/b': '2' };
  for (const digests of [{ a: '1', 'lib/b': '3' }, { a: '1' }, { a: '1', 'lib/b': '2', c: '4' }]) {
    const dir = outDirWith(Object.keys(digests));
    assert.throws(() => verifyDigests(dir, want, digests), /^Error: sha256 mismatch: (lib\/b|c)$/);
    assert.deepEqual(readdirSync(dir), ['.gitkeep']);
  }
});
test('verifyDigests keeps the outputs and counts them when every digest matches', () => {
  const dir = outDirWith(['a', 'lib/b']);
  assert.equal(verifyDigests(dir, { a: '1', 'lib/b': '2' }, { 'lib/b': '2', a: '1' }), 2);
  assert.deepEqual(readdirSync(dir).sort(), ['.gitkeep', 'a', 'lib']);
});
test('lock pins b11669 with 64-hex digests and the 10 macOS dylibs', () => {
  const hex = /^[0-9a-f]{64}$/;
  assert.equal(lock.build, 'b11669');
  assert.deepEqual(Object.keys(lock.base).sort(), ['aarch64-apple-darwin', 'x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu']);
  const assets = [...Object.values(lock.base), ...Object.values(lock.ci), ...Object.values(lock.cudaPacks ?? {}).flat()];
  for (const a of assets) {
    assert.match(a.asset, /^(llama-b11669-|cudart-llama-)/);
    assert.match(a.sha256, hex);
  }
  for (const a of [...Object.values(lock.base), ...Object.values(lock.ci)]) assert.ok(['metal', 'vulkan', 'cpu'].includes(a.backend));
  assert.equal(lock.macLibs.length, 10);
  for (const digests of Object.values(lock.files)) for (const d of Object.values(digests)) assert.match(d, hex);
});
