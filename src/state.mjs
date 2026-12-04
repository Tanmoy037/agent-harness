import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson, timestampId, slug, HarnessError } from './util.mjs';

/**
 * Everything the harness keeps inside a product folder lives under `.harness/`:
 *
 *   .harness/config.json            the modes chosen for this product
 *   .harness/memory/project.jsonl   what the team knows about this product
 *   .harness/runs/<id>/state.json   one run: every step, its result and its session id
 *   .harness/runs/<id>/logs/        raw agent transcripts
 *   .harness/worktrees/             one git worktree per engineering task
 *
 * A run is resumable: a finished step is never executed twice.
 */

export const harnessDir = (projectDir) => path.join(projectDir, '.harness');
export const configFile = (projectDir) => path.join(harnessDir(projectDir), 'config.json');
export const runsDir = (projectDir) => path.join(harnessDir(projectDir), 'runs');

export const loadProjectConfig = (projectDir) => readJson(configFile(projectDir), {});
export const saveProjectConfig = (projectDir, config) => writeJson(configFile(projectDir), config);

export function listRuns(projectDir) {
  const dir = runsDir(projectDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => fs.existsSync(path.join(dir, name, 'state.json')))
    .sort()
    .map((name) => readJson(path.join(dir, name, 'state.json')));
}

export function latestRun(projectDir) {
  return listRuns(projectDir).at(-1) ?? null;
}

export class RunState {
  constructor(projectDir, data) {
    this.projectDir = projectDir;
    this.data = data;
    this.dir = path.join(runsDir(projectDir), data.id);
    this.file = path.join(this.dir, 'state.json');
  }

  static create(projectDir, { request, modes, docsDir }) {
    const id = `${timestampId()}-${slug(request, 28)}-${randomUUID().slice(0, 6)}`;
    const state = new RunState(projectDir, {
      id,
      request,
      modes,
      docsDir,
      status: 'running',
      phase: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      baseBranch: null,
      branch: null,
      steps: {},
      values: {},
      gates: {},
      events: [],
    });
    state.save();
    return state;
  }

  static load(projectDir, id) {
    const file = path.join(runsDir(projectDir), id, 'state.json');
    if (!fs.existsSync(file)) throw new HarnessError(`No run "${id}" in ${projectDir}`);
    const state = new RunState(projectDir, readJson(file));
    state.recoverLogs();
    return state;
  }

  /** Recover early session IDs and completed reports even after a hard kill. Also
   * migrate old cumulative-cost accounting without making another model call. */
  recoverLogs() {
    const dir = path.join(this.dir, 'logs');
    if (!fs.existsSync(dir)) return;
    this.data.sessions ??= {};
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
      const stepId = name.replace(/(?:\.retry\d+)?\.jsonl$/, '');
      const step = this.data.steps[stepId];
      if (!step) continue;
      const stat = fs.statSync(path.join(dir, name));
      this.data.logOffsets ??= {};
      if (this.data.logOffsets[name] === stat.size) continue;
      let offset = 0;
      for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
        const current = !step.activeLog || (step.activeLog === name && offset >= (step.activeLogOffset ?? 0));
        offset += Buffer.byteLength(line) + 1;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const sessionId = event.session_id ?? (event.type === 'thread.started' ? event.thread_id : null);
        if (sessionId && current) step.sessionId = sessionId;
        if (current && event.type === 'assistant' && event.message?.usage) {
          const u = event.message.usage;
          step.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        }
        if (event.type === 'result' && sessionId && Number.isFinite(event.total_cost_usd)) {
          this.recordSession(sessionId, { costUsd: event.total_cost_usd, contextTokens: step.contextTokens }, false);
          const report = event.structured_output;
          if (current && !step.steeringPending && !event.is_error && report && (!report.status || report.status === 'done') && step.status !== 'done') {
            Object.assign(step, { status: 'done', report, recovered: true });
          }
        }
      }
      this.data.logOffsets[name] = stat.size;
    }
  }

  recordSession(id, update, save = true) {
    this.data.sessions ??= {};
    const old = this.data.sessions[id] ?? {};
    this.data.sessions[id] = {
      ...old, ...update,
      costUsd: Math.max(old.costUsd ?? 0, update.costUsd ?? 0),
    };
    if (save) this.save();
  }

  save() {
    this.data.updated = new Date().toISOString();
    writeJson(this.file, this.data);
  }

  get id() {
    return this.data.id;
  }

  logFile(stepId) {
    return path.join(this.dir, 'logs', `${stepId.replace(/[^a-zA-Z0-9._-]+/g, '_')}.jsonl`);
  }

  step(id) {
    return this.data.steps[id] ?? null;
  }

  setStep(id, patch) {
    this.data.steps[id] = { ...(this.data.steps[id] ?? {}), ...patch };
    this.save();
    return this.data.steps[id];
  }

  /** Small named values a phase needs to remember across a restart (answers, choices, loop counters). */
  get(key, fallback = undefined) {
    return key in this.data.values ? this.data.values[key] : fallback;
  }

  set(key, value) {
    this.data.values[key] = value;
    this.save();
  }

  event(type, detail = {}) {
    this.data.events.push({ at: new Date().toISOString(), type, ...detail });
    this.save();
  }

  setStatus(status, extra = {}) {
    Object.assign(this.data, { status, ...extra });
    this.save();
  }

  totals() {
    const steps = Object.values(this.data.steps);
    return {
      steps: steps.length,
      done: steps.filter((s) => s.status === 'done').length,
      failed: steps.filter((s) => s.status === 'failed').length,
      costUsd: Object.values(this.data.sessions ?? {}).reduce((sum, s) => sum + (s.costUsd ?? 0), 0)
        + steps.filter((s) => !this.data.sessions?.[s.sessionId]).reduce((sum, s) => sum + (s.costUsd ?? 0), 0),
      durationMs: steps.reduce((sum, s) => sum + (s.durationMs ?? 0), 0),
    };
  }
}
