import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson, HarnessError } from './util.mjs';

// Writers never edit state.json: the running process is its sole owner.
export function sendControl(state, { kind = 'steer', message = '' }) {
  if (!['steer', 'pause'].includes(kind)) throw new HarnessError('Unknown control command.');
  if (kind === 'steer' && !message.trim()) throw new HarnessError('Supply an instruction for the team.');
  const command = { id: `${Date.now()}-${randomUUID()}`, kind, message: message.trim(), at: new Date().toISOString() };
  writeJson(path.join(state.dir, 'inbox', `${command.id}.json`), command);
  return command;
}

export function pendingControl(state) {
  const dir = path.join(state.dir, 'inbox');
  if (!fs.existsSync(dir)) return [];
  const applied = new Set(state.data.controlApplied ?? []);
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => readJson(path.join(dir, f))).filter((c) => !applied.has(c.id));
}

export function applyControl(state, commands) {
  const applied = new Set(state.data.controlApplied ?? []);
  const instructions = state.data.instructions ?? [];
  for (const command of commands) {
    if (applied.has(command.id)) continue;
    if (command.kind === 'steer') instructions.push(command);
    applied.add(command.id);
  }
  state.data.instructions = instructions;
  state.data.controlApplied = [...applied];
  state.save();
}

export function acquireRunLock(projectDir, runId) {
  const file = path.join(projectDir, '.harness', 'active.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, runId }));
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let lock;
      try { lock = readJson(file); } catch { throw new HarnessError(`Cannot read ${file}; another run may be starting.`); }
      try { process.kill(lock.pid, 0); }
      catch (e) {
        if (e.code === 'ESRCH') { fs.rmSync(file, { force: true }); continue; }
      }
      throw new HarnessError(`Run ${lock.runId} is already active (PID ${lock.pid}). Use "harness steer" or "harness pause" in another terminal.`);
    }
  }
  throw new HarnessError('Could not acquire the project run lock.');
}
