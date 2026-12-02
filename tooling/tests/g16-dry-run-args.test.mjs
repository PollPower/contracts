// tooling/g16/g16-dry-run.sh passes the work dir's paths as single arguments,
// spaces included (Windows user paths often have them). Runs the script with a
// stand-in `node` on PATH that records each call's arguments; no devnet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bash = spawnSync('bash', ['-c', 'true']).status === 0;

test('DR-1: every council call gets --record, --inputs, --g16 and --council-keys as one argument each, with a space in the work dir', { skip: bash ? false : 'no bash' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g16 dry '));
  try {
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const log = path.join(tmp, 'calls.log');
    // One line per call: the arguments separated by a unit separator.
    fs.writeFileSync(path.join(bin, 'node'), `#!/usr/bin/env bash\n(IFS=$'\\x1f'; printf '%s\\n' "$*") >> "$CALLS_LOG"\n`, { mode: 0o755 });
    const work = path.join(tmp, 'work dir');
    const r = spawnSync('bash', [path.join(ROOT, 'tooling', 'g16', 'g16-dry-run.sh'), work], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CALLS_LOG: log },
    });
    assert.equal(r.status, 0, r.stderr);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('\x1f'));
    const council = calls.filter((c) => c[0] === 'tooling/council/council-approve.mjs');
    assert.ok(council.length >= 12, `council-approve calls: ${council.length}`);
    for (const c of council) {
      for (const [flag, file] of [['--record', 'inputs.record.json'], ['--inputs', 'inputs.json'], ['--g16', 'g16-params.json'], ['--council-keys', 'council-keys.json']]) {
        const v = c[c.indexOf(flag) + 1];
        assert.ok(c.includes(flag) && v.startsWith(work) && v.endsWith(file), `${c[1]} ${flag}: ${v}`);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
