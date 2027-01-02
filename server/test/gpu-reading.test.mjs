import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../gpu.ps1', import.meta.url));

// gpu.ps1 with nvidia-smi replaced by a file that prints one line.
function read(line) {
  const dir = mkdtempSync(path.join(tmpdir(), 'xgpu-'));
  try {
    const stub = path.join(dir, 'smi.cmd');
    writeFileSync(stub, '@echo ' + line + '\r\n');
    return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `$global:XenonNvidiaSmiPath = '${stub}'; & '${script}'`], { encoding: 'utf8' }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('GPU readings survive whole numbers, decimals and missing fields', { skip: process.platform !== 'win32' }, () => {
  const old = read('7, 45, 1339, 8192, NVIDIA GeForce RTX 3070');
  assert.deepEqual([old.gpu, old.gpuTemp, old.vramTotal], [7, 45, 8589934592]);
  // Driver 621.47 started sending decimals, which used to read as "no temperature".
  const now = read('7, 45.41, 1339, 8192, NVIDIA GeForce RTX 3070');
  assert.deepEqual([now.gpu, now.gpuTemp, now.vramUsed], [7, 45, 1339 * 1048576]);
  const none = read('[N/A], [N/A], 1339, 8192, NVIDIA GeForce RTX 3070');
  assert.deepEqual([none.gpu, none.gpuTemp, none.gpuName], [null, null, 'NVIDIA GeForce RTX 3070']);
});
