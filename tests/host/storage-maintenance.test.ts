import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, linkSync } from 'node:fs';
import path from 'node:path';
import { scanStorage, cleanStorage } from '../../src/host/storage-maintenance.js';
import { withCurrentSessionIdProvider } from '../../src/session/state.js';

test('only selected, unchanged cold rotations can be removed', async () => {
  const previous = process.cwd();
  const scratch = path.resolve('.mocode/scratch/20261224-111640-859-8b5bb8c3');
  mkdirSync(scratch, { recursive: true });
  const temp = mkdtempSync(path.join(scratch, 'storage-'));
  try {
    process.chdir(temp);
    const old = new Date(Date.now() - 60 * 86400000);
    const write = (file: string, text = 'xyz') => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      utimesSync(file, old, old);
    };
    const dir = '.mocode/sessions/old';
    for (const name of ['session.json', 'trace.jsonl', 'trace.1.jsonl.gz', 'trace.2.jsonl.gz', 'snapshots.json'])
      write(`${dir}/${name}`);
    write('.mocode/models/a');
    write('.mocode/screenshots/a.png');
    linkSync(`${dir}/trace.1.jsonl.gz`, `${dir}/trace.3.jsonl.gz`);
    const scan = await scanStorage();
    assert.equal(scan.total, 24);
    assert.equal(
      scan.groups.reduce((sum, g) => sum + g.bytes, 0),
      24,
    );
    assert.deepEqual(
      scan.candidates.map((c) => c.path),
      ['sessions/old/trace.2.jsonl.gz'],
    );
    const token = scan.candidates[0].token;
    const file = `${dir}/trace.2.jsonl.gz`;
    await withCurrentSessionIdProvider(
      () => 'old',
      async () => assert.equal((await cleanStorage([token])).removed, 0),
    );
    write('.mocode/memory.jsonl', 'sessions/old/trace.2.jsonl.gz');
    assert.equal((await cleanStorage([token])).skipped, 1);
    write('.mocode/memory.jsonl', '');
    write(file, 'changed');
    assert.equal((await cleanStorage([token, file])).skipped, 2);
    const latest = (await scanStorage()).candidates[0];
    assert.deepEqual(await cleanStorage([latest.token]), { removed: 1, bytes: 7, skipped: 0 });
    assert.equal(existsSync(file), false);
    for (const other of [
      '.mocode/models/a',
      '.mocode/screenshots/a.png',
      `${dir}/snapshots.json`,
      `${dir}/trace.1.jsonl.gz`,
    ])
      assert.ok(existsSync(other));
  } finally {
    process.chdir(previous);
    rmSync(temp, { recursive: true, force: true });
  }
});
