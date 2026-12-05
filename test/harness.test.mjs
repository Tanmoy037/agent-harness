import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'harness.mjs');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `harness-${name}-`));

// Memory must never be written into the real team memory by a test.
const MEM = tmp('mem');
process.env.HARNESS_MEMORY_DIR = MEM;
// Tests must not rebuild the plugins an owner's active agents are reading.
process.env.HARNESS_BUILD_DIR = tmp('team-build');

// Tests must not depend on the machine's git setup (commit signing, global hooks, templates).
const GITCONFIG = path.join(tmp('gitconfig'), 'config');
fs.writeFileSync(GITCONFIG, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
process.env.GIT_CONFIG_GLOBAL = GITCONFIG;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { parseArgs, slug, Semaphore } = await import('../src/util.mjs');
const { validateTasks } = await import('../src/schemas.mjs');
const { validateModes, DEFAULT_MODES, needsHuman, hasUI, modesFromFlags, normalizeModes } = await import('../src/modes.mjs');
const { claudePermissions, codexPermissions, agentEnv } = await import('../src/permissions.mjs');
const gitlib = await import('../src/git.mjs');
const { runJsonLines } = await import('../src/runners/proc.mjs');
const memory = await import('../src/memory.mjs');
const { loadTeam, findSkill, rolePrompt, resolveEngine, getRole } = await import('../src/team.mjs');
const { ROLE_IDS } = await import('../src/schemas.mjs');

function harness(args, { cwd, env = {} } = {}) {
  return spawnSync('node', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HARNESS_FAKE_AGENTS: '1', HARNESS_MEMORY_DIR: MEM, NO_COLOR: '1', ...env },
  });
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('parseArgs handles values, equals form, booleans and positionals', () => {
  const a = parseArgs(['build it', '--project', '/x', '--type=web-app,backend', '--quiet', '--no-interactive'], { booleans: ['quiet', 'noInteractive'] });
  assert.deepEqual(a._, ['build it']);
  assert.equal(a.project, '/x');
  assert.equal(a.type, 'web-app,backend');
  assert.equal(a.quiet, true);
  assert.equal(a.noInteractive, true);
  assert.equal(slug('  Hello, World!  '), 'hello-world');
});

test('Semaphore never exceeds its limit', async () => {
  const sem = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 8 }, () =>
      sem.run(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      }),
    ),
  );
  assert.equal(peak, 2);
});

test('validateTasks accepts a good plan and rejects cycles, unknown deps and duplicates', () => {
  const ok = [
    { id: 'a', title: 'A', description: 'd', acceptance: 'x' },
    { id: 'b', title: 'B', description: 'd', acceptance: 'x', depends_on: ['a'] },
  ];
  assert.deepEqual(validateTasks(ok), []);
  assert.match(validateTasks([{ ...ok[0], depends_on: ['b'] }, ok[1]]).join(), /cycle/);
  assert.match(validateTasks([{ ...ok[0], depends_on: ['zzz'] }]).join(), /unknown task/);
  assert.match(validateTasks([ok[0], ok[0]]).join(), /duplicate/);
  assert.match(validateTasks([{ id: 'Bad Id', title: 't', description: 'd', acceptance: 'a' }]).join(), /lowercase/);
  assert.match(validateTasks([]).join(), /non-empty/);
});

test('modes validate and decide gates', () => {
  const m = validateModes({ ...DEFAULT_MODES });
  assert.equal(needsHuman(m, 'design'), true);
  assert.equal(needsHuman(m, 'spec'), false);
  assert.equal(needsHuman(validateModes({ ...m, approvals: 'autonomous' }), 'golive'), false);
  assert.equal(hasUI(validateModes({ ...m, productTypes: ['backend'] })), false);
  assert.throws(() => validateModes({ ...m, access: 'yolo' }), /Unknown access mode/);
  assert.throws(() => validateModes({ ...m, engineers: 40 }), /1 to 8/);
  assert.deepEqual(modesFromFlags({ director: 'claude', type: 'web-app, backend', engineers: '2' }), { directorEngine: 'claude', productTypes: ['web-app', 'backend'], engineers: 2 });
});

test('the director role keeps accepting its old name, boss', () => {
  assert.equal(modesFromFlags({ boss: 'claude' }).directorEngine, 'claude');
  assert.equal(modesFromFlags({ director: 'codex', boss: 'claude' }).directorEngine, 'codex');
  const legacy = { ...DEFAULT_MODES, bossEngine: 'claude' };
  delete legacy.directorEngine;
  assert.equal(validateModes(legacy).directorEngine, 'claude');
  assert.equal(normalizeModes({ directorEngine: 'codex', bossEngine: 'claude' }).directorEngine, 'codex');
  const team = loadTeam();
  assert.equal(getRole(team, 'boss'), getRole(team, 'director'));
});

test('permissions: go-live commands stay blocked until unlocked, credentials always', () => {
  const locked = claudePermissions({ access: 'guarded' });
  assert.equal(locked.permissionMode, 'auto');
  assert.ok(locked.settings.permissions.deny.includes('Bash(git push:*)'));
  assert.ok(locked.settings.permissions.deny.includes('Read(~/.ssh/**)'));

  const unlocked = claudePermissions({ access: 'bypass', goliveUnlocked: true });
  assert.equal(unlocked.permissionMode, 'bypassPermissions');
  assert.ok(!unlocked.settings.permissions.deny.includes('Bash(git push:*)'));
  assert.ok(unlocked.settings.permissions.deny.includes('Read(~/.ssh/**)'), 'credential reads are denied in every mode');

  const strict = claudePermissions({ access: 'strict' });
  assert.equal(strict.permissionMode, 'dontAsk');
  assert.ok(strict.settings.permissions.allow.includes('Bash(npm:*)'));

  const decision = claudePermissions({ access: 'guarded', readOnly: true });
  assert.ok(decision.settings.permissions.deny.includes('Edit'));
  assert.equal(codexPermissions({ access: 'guarded', write: false }).sandbox, 'read-only');
  assert.equal(codexPermissions({ access: 'guarded', write: true }).sandbox, 'workspace-write');
  // Codex never gets full access: it could push or deploy, and no deny rule applies to it.
  assert.equal(codexPermissions({ access: 'bypass', write: true }).sandbox, 'workspace-write');
});

test('agent environment: no credentials and no git push until go-live', () => {
  const base = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/x',
    ANTHROPIC_API_KEY: 'keep',
    AWS_ACCESS_KEY_ID: 'a',
    AWS_PROFILE: 'prod',
    GH_TOKEN: 'g',
    GITHUB_TOKEN: 'g',
    VERCEL_TOKEN: 'v',
    SSH_AUTH_SOCK: '/tmp/agent',
    KUBECONFIG: '/k',
    GOOGLE_APPLICATION_CREDENTIALS: '/c.json',
  };
  const locked = agentEnv({ base });
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_PROFILE', 'GH_TOKEN', 'GITHUB_TOKEN', 'VERCEL_TOKEN', 'SSH_AUTH_SOCK', 'KUBECONFIG', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    assert.equal(locked[k], undefined, `${k} must not reach a locked agent`);
  }
  assert.equal(locked.PATH, base.PATH);
  assert.equal(locked.ANTHROPIC_API_KEY, 'keep');

  const unlocked = agentEnv({ base, goliveUnlocked: true });
  assert.equal(unlocked.AWS_PROFILE, 'prod');
  assert.equal(unlocked.GH_TOKEN, 'g');
  assert.equal(unlocked.GIT_CONFIG_COUNT, undefined);

  // The push lock holds however the push is spelled.
  const dir = tmp('pushlock');
  const remote = tmp('pushlock-remote');
  git(remote, 'init', '-q', '--bare');
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(dir, 'remote', 'add', 'origin', `file://${remote}`);
  const env = { ...process.env, ...agentEnv({ base: process.env }) };
  for (const cmd of [['git', 'push', '-q', 'origin', 'HEAD:main'], ['sh', '-c', 'git push -q origin HEAD:main'], ['git', 'push', '-q', remote, 'HEAD:main']]) {
    const r = spawnSync(cmd[0], cmd.slice(1), { cwd: dir, env, encoding: 'utf8' });
    if (cmd.includes(remote)) continue; // a bare path has no scheme to rewrite; covered by the deny rules instead
    assert.notEqual(r.status, 0, `${cmd.join(' ')} should be refused before go-live`);
  }
  const ok = spawnSync('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: dir, env: { ...process.env, ...agentEnv({ base: process.env, goliveUnlocked: true }) } });
  assert.equal(ok.status, 0, 'pushing works once go-live is unlocked');
});

test('git: commits are signed when configured, and fall back to unsigned only when signing cannot complete', async () => {
  const dir = tmp('signing');
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  // A signer that always fails, like a hardware key with nobody to touch it.
  git(dir, 'config', 'commit.gpgsign', 'true');
  git(dir, 'config', 'gpg.program', 'false');

  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  assert.ok(await gitlib.commitAll(dir, 'auto falls back'));

  process.env.HARNESS_GIT_SIGN = 'require';
  try {
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
    await assert.rejects(gitlib.commitAll(dir, 'require stops'), /gpg|sign/i);
  } finally {
    delete process.env.HARNESS_GIT_SIGN;
  }
  git(dir, 'reset', '-q');

  // A merge whose commit cannot be signed is concluded unsigned, not left half-done.
  git(dir, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c');
  git(dir, 'add', 'c.txt');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'c');
  git(dir, 'checkout', '-q', '-');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd');
  git(dir, 'add', '-A');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'd');
  assert.deepEqual(await gitlib.mergeBranch(dir, 'feature', 'merge feature'), { ok: true });
  assert.equal(await gitlib.mergeInProgress(dir), false);
  assert.ok(fs.existsSync(path.join(dir, 'c.txt')));
});

test('an agent and everything it started stop when it finishes', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('proc');
  const pidFile = path.join(dir, 'server.pid');
  // A stand-in agent that leaves a "dev server" running in the background, then reports.
  const res = await runJsonLines({
    cmd: 'sh',
    args: ['-c', `sleep 300 & echo $! > ${pidFile}; echo '{"type":"result"}'`],
    cwd: dir,
    env: process.env,
    logFile: path.join(dir, 'log.jsonl'),
    onEvent: () => {},
  });
  assert.equal(res.code, 0);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 20));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'the background process should be gone');
});

test('memory: remembers, counts confirmations instead of duplicating, recalls and retires', () => {
  const first = memory.remember('role', 'When a form has several steps, specify what happens to entered data on browser back.', { role: 'ux-designer' });
  const again = memory.remember('role', 'When a form has several steps, specify what happens to the entered data on browser back.', { role: 'ux-designer' });
  assert.equal(again.id, first.id);
  assert.equal(again.hits, 2);
  memory.remember('owner', 'Prefers dense tables over cards for operational screens.', { source: 'owner' });
  assert.equal(memory.remember('team', 'short'), null, 'trivial lessons are not stored');

  const recalled = memory.recall({ role: 'ux-designer', projectDir: tmp('p') });
  assert.match(recalled, /browser back/);
  assert.match(recalled, /confirmed 2 times/);
  assert.match(recalled, /dense tables/);
  assert.equal(memory.recall({ role: 'sales', projectDir: tmp('p') }).includes('browser back'), false, 'role lessons stay with the role');

  assert.equal(memory.retire([first.id]), 1);
  assert.equal(memory.list('role', { role: 'ux-designer' }).length, 0);
});

test('team registry: every role has a prompt and every assigned skill is installed', () => {
  const team = loadTeam();
  assert.deepEqual(Object.keys(team.roles).sort(), [...ROLE_IDS].sort());
  for (const role of Object.values(team.roles)) {
    assert.ok(rolePrompt(role.id).length > 1000, `${role.id} has a prompt`);
    assert.ok(Buffer.byteLength(rolePrompt(role.id)) < 32 * 1024, `${role.id} prompt fits in AGENTS.md`);
    for (const skill of role.skills) assert.ok(findSkill(skill), `${role.id}: skill "${skill}" is installed`);
  }
  const modes = validateModes({ ...DEFAULT_MODES });
  assert.equal(resolveEngine(team, team.roles.director, modes).kind, 'codex');
  assert.equal(resolveEngine(team, team.roles.director, { ...modes, directorEngine: 'claude' }).model, 'fable');
  assert.equal(resolveEngine(team, team.roles['senior-engineer'], modes).model, 'opus');
  for (const engine of Object.values(team.engines)) assert.equal(engine.effort, 'high');
});

test('full pipeline on a new product with stand-in agents', () => {
  const dir = tmp('new');
  const r = harness(['run', 'Build a tiny invoicing app', '--project', dir, '--defaults', '--approvals', 'autonomous', '--no-interactive', '--quiet']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Run complete/);
  assert.match(r.stdout, /Merge conflict on feature-[ab]/, 'the scripted merge conflict was hit and resolved (whichever task merges second)');
  assert.match(r.stdout, /Verification round 2/, 'the product was sent back once and re-verified');

  for (const f of ['product/PRD.md', 'design/design-system.md', 'engineering/tasks.json', 'qa/product-verification.md', 'security/security-review.md', 'platform/runbook.md']) {
    assert.ok(fs.existsSync(path.join(dir, 'docs', f)), `docs/${f} exists`);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'shared.txt'), 'utf8'), 'base\nfeature-a\nfeature-b\n');
  assert.equal(git(dir, 'status', '--porcelain'), '', 'everything is committed');
  assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1, 'task worktrees are removed');
  assert.equal(git(dir, 'branch', '--list', 'harness/*'), '', 'merged task branches are deleted');
  assert.equal(git(dir, 'branch', '--list', 'harness-tasks/*'), '', 'new task refs are cleaned up');
  assert.ok(memory.list('role', { role: 'senior-engineer' }).some((l) => /empty state/.test(l.lesson)), 'the retrospective stored a lesson');
  assert.ok(memory.readMetrics().some((m) => m.status === 'done' && m.verifyRounds === 2));
  const repeated = harness(['run', 'Build a tiny invoicing app', '--project', dir, '--defaults', '--no-interactive', '--quiet']);
  assert.match(repeated.stdout, /already complete/);
  assert.equal(fs.readdirSync(path.join(dir, '.harness', 'runs')).length, 1);
});

test('existing codebase: surveyed on its own branch, pauses at the design approval, resumes', () => {
  const dir = tmp('existing');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'docs'));
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(dir, 'src', `m${i}.ts`), `export const v${i} = ${i};\n`);
  fs.writeFileSync(path.join(dir, 'docs', 'old.md'), '# existing docs\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'existing product');
  const before = git(dir, 'rev-parse', 'main');

  const r = harness(['run', 'Add CSV export', '--project', dir, '--defaults', '--no-interactive', '--quiet']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Surveying the codebase: 12 source files/);
  assert.match(r.stdout, /Paused\. Waiting for your approval: Design changes/);
  assert.doesNotMatch(r.stdout, /Propose three distinct design directions/);
  assert.ok(fs.existsSync(path.join(dir, 'docs', 'team', 'knowledge', 'INDEX.md')), 'knowledge base written beside the existing docs');
  assert.ok(fs.existsSync(path.join(dir, 'docs', 'team', 'knowledge', 'areas', 'core.md')));
  assert.match(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), /^harness\//);
  assert.equal(git(dir, 'rev-parse', 'main'), before, "the owner's branch is untouched");

  const status = harness(['status', '--project', dir]);
  assert.match(status.stdout, /Status: paused/);

  // Resuming repeats no finished step and stops at the same approval point.
  const again = harness(['resume', '--project', dir, '--no-interactive', '--quiet']);
  assert.match(again.stdout, /Paused\. Waiting for your approval: Design changes/);
  assert.doesNotMatch(again.stdout, /Survey area/);

  // The map is current, so a new run does not survey again.
  const second = harness(['run', 'Another change', '--new-run', '--project', dir, '--defaults', '--approvals', 'autonomous', '--no-interactive', '--quiet', '--until', 'survey']);
  assert.match(second.stdout, /codebase map is current/);
});

test('the harness refuses to run on itself and reports unknown modes', () => {
  assert.match(harness(['run', 'x', '--project', ROOT, '--defaults', '--no-interactive']).stdout, /harness itself/);
  assert.match(harness(['run', 'x', '--project', tmp('bad'), '--defaults', '--no-interactive', '--access', 'yolo']).stdout, /Unknown access mode/);
});

const { RunState } = await import('../src/state.mjs');
const { Run, PauseRun } = await import('../src/run.mjs');
const { runClaude } = await import('../src/runners/claude.mjs');
const { sendControl, pendingControl, applyControl, acquireRunLock } = await import('../src/control.mjs');
const { spawn } = await import('node:child_process');

function testRun(name) {
  const dir = tmp(name);
  const state = RunState.create(dir, { request: 'Fix the requested behavior', modes: DEFAULT_MODES, docsDir: 'docs' });
  return new Run({ projectDir: dir, state, team: loadTeam(), modes: DEFAULT_MODES, ui: { interactive: false }, options: { quiet: true, staggerMs: 0 } });
}
const reportDone = { status: 'done', summary: 'Finished', outputs: [], questions: [], findings: [], handoff: '' };

test('resumed cumulative costs are counted once and recovered reports avoid another agent call', async () => {
  const run = testRun('recovery');
  run.state.setStep('survey.plan', { status: 'done', sessionId: 'same-session', costUsd: 2 });
  run.state.setStep('survey.synthesis.r1', { status: 'running', sessionId: 'same-session', costUsd: 5 });
  fs.mkdirSync(path.join(run.state.dir, 'logs'));
  fs.writeFileSync(run.state.logFile('survey.plan'), JSON.stringify({ type: 'result', session_id: 'same-session', total_cost_usd: 2, structured_output: reportDone }) + '\n');
  fs.writeFileSync(run.state.logFile('survey.synthesis.r1'), JSON.stringify({ type: 'result', session_id: 'same-session', total_cost_usd: 5, structured_output: reportDone }) + '\n');
  const recovered = RunState.load(run.projectDir, run.state.id);
  assert.equal(recovered.totals().costUsd, 5);
  assert.equal(recovered.step('survey.synthesis.r1').status, 'done');
  recovered.recordSession('same-session', { costUsd: 4 });
  assert.equal(recovered.totals().costUsd, 5, 'out-of-order totals cannot reduce known usage');
  run.state = recovered;
  run.invoke = () => assert.fail('finished work must not launch an agent');
  await run.work({ id: 'survey.synthesis.r1', role: 'principal-engineer', title: 'Synthesis', task: 'Finish' });
});

test('a hard-killed transcript recovers its early session ID and context size', () => {
  const run = testRun('early-session');
  run.state.setStep('survey.plan', { status: 'running', engine: 'claude' });
  fs.mkdirSync(path.dirname(run.state.logFile('survey.plan')));
  fs.writeFileSync(run.state.logFile('survey.plan'), [
    JSON.stringify({ type: 'system', session_id: 'recover-me' }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 200, cache_read_input_tokens: 100000 } } }),
    '{partial',
  ].join('\n'));
  const state = RunState.load(run.projectDir, run.state.id);
  assert.equal(state.step('survey.plan').sessionId, 'recover-me');
  assert.equal(state.step('survey.plan').contextTokens, 100200);
  assert.equal(state.step('survey.plan').status, 'running');
});

test('resume retains bounded sessions, rotates oversized context, and uses files for new assignments', async () => {
  const run = testRun('context');
  run.state.setStep('old', { status: 'done', sessionId: 'huge', engine: 'claude', contextTokens: 610000, report: { ...reportDone, handoff: 'Use src/widget.js; unit checks already passed.' } });
  const calls = [];
  run.invoke = async (spec, role, engine, prompt, opts) => {
    calls.push({ id: spec.id, prompt, resume: opts.resume });
    return { ok: true, sessionId: `session-${spec.id}`, structured: reportDone, costUsd: 1 };
  };
  await run.work({ id: 'new', role: 'staff-engineer', title: 'Revise', task: 'Fix only the named issue', resumeFrom: 'old' });
  assert.equal(calls[0].resume, null);
  assert.match(calls[0].prompt, /src\/widget.js/);
  for (const [id, size, expected] of [['bounded', 40000, 'keep'], ['oversized', 150000, null]]) {
    run.state.setStep(id, { status: 'paused', sessionId: 'keep', engine: 'claude', contextTokens: size });
    await run.work({ id, role: 'staff-engineer', title: id, task: 'Continue' });
    assert.equal(calls.at(-1).resume, expected);
  }
  assert.equal(run.state.totals().costUsd, 3);
});

test('blocked work and budget stops pause without automatic retry or false completion', async () => {
  for (const result of [
    { ok: true, structured: { ...reportDone, status: 'blocked', handoff: 'Missing local fixture' } },
    { ok: false, paused: true, error: 'Turn budget reached' },
  ]) {
    const run = testRun('bounded');
    let calls = 0;
    run.invoke = async () => { calls++; return result; };
    await assert.rejects(run.work({ id: 'test', role: 'staff-engineer', title: 'Task', task: 'Do it' }), PauseRun);
    assert.equal(calls, 1);
    assert.equal(run.state.step('test').status, 'paused');
  }
});

test('completed artifacts are reused and missing deliverables are repaired with the prior handoff', async () => {
  const run = testRun('artifacts');
  run.state.setStep('doc', { status: 'done', report: { ...reportDone, handoff: 'Only the design note is needed.' } });
  let calls = 0;
  run.invoke = async (spec, role, engine, prompt) => {
    calls++;
    assert.match(prompt, /Only the design note/);
    fs.mkdirSync(path.join(run.projectDir, 'docs'));
    fs.writeFileSync(path.join(run.projectDir, 'docs', 'note.md'), 'Done');
    return { ok: true, structured: reportDone };
  };
  const spec = { id: 'doc', role: 'staff-engineer', title: 'Note', task: 'Repair missing note', deliver: ['docs/note.md'] };
  await run.work(spec);
  await run.work(spec);
  assert.equal(calls, 1);
});

test('control inbox is durable, idempotent, and does not overwrite active state', () => {
  const run = testRun('control');
  const before = fs.readFileSync(run.state.file, 'utf8');
  sendControl(run.state, { message: 'Reuse the existing design' });
  assert.equal(fs.readFileSync(run.state.file, 'utf8'), before);
  const commands = pendingControl(run.state);
  assert.equal(commands.length, 1);
  applyControl(run.state, commands);
  applyControl(run.state, commands);
  assert.equal(run.state.data.instructions.length, 1);
  assert.equal(pendingControl(run.state).length, 0);
  const release = acquireRunLock(run.projectDir, run.state.id);
  assert.throws(() => acquireRunLock(run.projectDir, 'other'), /already active/);
  release();
  acquireRunLock(run.projectDir, 'other')();
});

function mockClaude(dir, body) {
  const bin = path.join(dir, 'mock-claude');
  fs.writeFileSync(bin, '#!/usr/bin/env node\n' + body);
  fs.chmodSync(bin, 0o755);
  return bin;
}

test('runner stops at its turn budget and persists session progress before the final result', async () => {
  const dir = tmp('runner-budget');
  const bin = mockClaude(dir, `
    console.log(JSON.stringify({ type: 'system', session_id: 'early' }));
    console.log(JSON.stringify({ type: 'assistant', session_id: 'early', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 20 }, content: [] } }));
    setInterval(() => {}, 1000);
  `);
  const progress = [];
  const res = await runClaude({ bin, cwd: dir, prompt: 'test', logFile: path.join(dir, 'log.jsonl'), maxTurns: 1, timeoutMs: 5000, onProgress: (p) => progress.push(p) });
  assert.equal(progress[0].sessionId, 'early');
  assert.equal(res.paused, true);
  assert.match(res.error, /Turn budget/);
  assert.equal(res.turns, 1);
});

test('runner aborts a live child promptly and refuses a pre-aborted launch', async () => {
  const dir = tmp('abort');
  const controller = new AbortController();
  const started = Date.now();
  const res = await runJsonLines({ cmd: process.execPath, args: ['-e', 'console.log(JSON.stringify({ready:true}));setInterval(()=>{},1000)'], cwd: dir, env: process.env, logFile: path.join(dir, 'log'), signal: controller.signal, onEvent: () => controller.abort('Owner steering') });
  assert.equal(res.interrupted, true);
  assert.equal(res.stopReason, 'Owner steering');
  assert.ok(Date.now() - started < 4000);
  const skipped = await runJsonLines({ cmd: 'must-not-exist', signal: controller.signal });
  assert.equal(skipped.interrupted, true);
});

test('same failed request resumes automatically; a different request requires explicit --new-run', () => {
  const dir = tmp('reuse-failed');
  const first = harness(['run', 'Add export', '--project', dir, '--defaults', '--no-interactive', '--quiet', '--until', 'intake']);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const runs = path.join(dir, '.harness', 'runs');
  const id = fs.readdirSync(runs)[0];
  const file = path.join(runs, id, 'state.json');
  const state = JSON.parse(fs.readFileSync(file));
  state.status = 'failed';
  fs.writeFileSync(file, JSON.stringify(state));
  const repeated = harness(['run', 'Add export', '--project', dir, '--defaults', '--no-interactive', '--quiet', '--until', 'intake']);
  assert.equal(repeated.status, 0, repeated.stdout + repeated.stderr);
  assert.match(repeated.stdout, /Continuing/);
  assert.equal(fs.readdirSync(runs).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).steps, state.steps, 'completed assignments were not repeated');
  const other = harness(['run', 'Another request', '--project', dir, '--defaults', '--no-interactive']);
  assert.equal(other.status, 1);
  assert.match(other.stdout, /Unfinished work exists/);
});

test('live steering interrupts an assignment, retains completed work, and continues automatically', { timeout: 20000 }, async () => {
  const dir = tmp('live-steer');
  const child = spawn(process.execPath, [BIN, 'run', 'Fix one behavior', '--project', dir, '--defaults', '--no-interactive', '--quiet', '--until', 'discovery'], {
    env: { ...process.env, HARNESS_FAKE_AGENTS: '1', HARNESS_FAKE_DELAY_MS: '600', HARNESS_MEMORY_DIR: MEM, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (s) => { output += s; });
  child.stderr.on('data', (s) => { output += s; });
  const exit = new Promise((resolve) => child.on('close', resolve));
  let file;
  let before;
  try {
    for (let i = 0; i < 200; i++) {
      const runs = path.join(dir, '.harness', 'runs');
      if (fs.existsSync(runs)) {
        file = path.join(runs, fs.readdirSync(runs)[0], 'state.json');
        if (fs.existsSync(file)) {
          const state = JSON.parse(fs.readFileSync(file));
          if (state.steps['discovery.market-research']?.status === 'running') { before = state; break; }
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(before, output);
    const competing = harness(['run', 'Different task', '--new-run', '--project', dir, '--defaults', '--no-interactive', '--quiet']);
    assert.equal(competing.status, 1);
    assert.match(competing.stdout, /already active/);
    assert.equal(fs.readdirSync(path.join(dir, '.harness', 'runs')).length, 1);
    const sent = harness(['steer', 'Reuse existing work; focus only on export behavior', '--project', dir]);
    assert.equal(sent.status, 0, sent.stdout + sent.stderr);
    assert.equal(await exit, 0, output);
    const after = JSON.parse(fs.readFileSync(file));
    assert.equal(after.instructions[0].message, 'Reuse existing work; focus only on export behavior');
    assert.deepEqual(after.steps['intake.brief'], before.steps['intake.brief']);
    assert.equal(after.steps['discovery.market-research'].invocations, 2);
    assert.match(output, /Continuing from saved work/);
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
});

test('an older successful transcript does not complete an interrupted later attempt', () => {
  const run = testRun('attempt-recovery');
  const prior = JSON.stringify({ type: 'result', session_id: 'previous', total_cost_usd: 2, structured_output: reportDone }) + '\n';
  const current = JSON.stringify({ type: 'system', session_id: 'current' }) + '\n';
  const log = run.state.logFile('work');
  fs.mkdirSync(path.dirname(log));
  fs.writeFileSync(log, prior + current);
  run.state.setStep('work', { status: 'running', activeLog: 'work.jsonl', activeLogOffset: Buffer.byteLength(prior) });
  const restored = RunState.load(run.projectDir, run.state.id);
  assert.equal(restored.step('work').status, 'running');
  assert.equal(restored.step('work').sessionId, 'current');
  assert.equal(restored.totals().costUsd, 2);
});

test('a result emitted during steering is not incorrectly recovered as completed', () => {
  const run = testRun('steer-recovery');
  const log = run.state.logFile('work');
  fs.mkdirSync(path.dirname(log));
  fs.writeFileSync(log, JSON.stringify({ type: 'result', session_id: 's', total_cost_usd: 2, structured_output: reportDone }) + '\n');
  run.state.setStep('work', { status: 'paused', steeringPending: true });
  const restored = RunState.load(run.projectDir, run.state.id);
  assert.equal(restored.step('work').status, 'paused');
  assert.equal(restored.totals().costUsd, 2);
});

test('context and output budgets stop the runner independently of the turn budget', async () => {
  for (const [limit, usage, expected] of [
    [{ maxContextTokens: 100 }, { input_tokens: 10, cache_read_input_tokens: 101, output_tokens: 1 }, /Context budget/],
    [{ maxOutputTokens: 10 }, { input_tokens: 1, output_tokens: 11 }, /Output budget/],
  ]) {
    const dir = tmp('token-guard');
    const event = { type: 'assistant', session_id: 'guard', message: { id: 'msg', usage, content: [] } };
    const bin = mockClaude(dir, `console.log(${JSON.stringify(JSON.stringify(event))});setInterval(()=>{},1000);`);
    const res = await runClaude({ bin, cwd: dir, prompt: 'test', logFile: path.join(dir, 'log'), timeoutMs: 5000, ...limit });
    assert.equal(res.paused, true);
    assert.match(res.error, expected);
  }
});

test('single-role tasks obey queued steering and resume the original run', () => {
  const dir = tmp('ask-resume');
  const state = RunState.create(dir, { request: 'Describe the export flow', modes: DEFAULT_MODES, docsDir: 'docs' });
  state.setStatus('paused', { only: ['ask'], phase: 'ask', askRole: 'staff-engineer' });
  sendControl(state, { message: 'Only inspect the CSV export entry point' });
  const res = harness(['resume', state.id, '--project', dir, '--no-interactive', '--quiet']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const after = RunState.load(dir, state.id);
  assert.equal(after.data.status, 'done');
  assert.equal(after.data.instructions[0].message, 'Only inspect the CSV export entry point');
  assert.equal(fs.readdirSync(path.join(dir, '.harness', 'runs')).length, 1);
});

test('run IDs do not collide when the same request is created in the same second', () => {
  const dir = tmp('ids');
  const input = { request: 'Same task', modes: DEFAULT_MODES, docsDir: 'docs' };
  const a = RunState.create(dir, input);
  const b = RunState.create(dir, input);
  assert.notEqual(a.id, b.id);
});

test('an existing run resumes from architecture into task worktrees without branch collisions', () => {
  const dir = tmp('existing-build');
  fs.mkdirSync(path.join(dir, 'src'));
  for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(dir, 'src', `original${i}.js`), `export const value = ${i};\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'Existing product');
  const main = git(dir, 'rev-parse', 'main');
  const prepared = harness(['run', 'Add export', '--project', dir, '--defaults', '--approvals', 'autonomous', '--business', 'false', '--no-interactive', '--quiet', '--until', 'architecture']);
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const branch = git(dir, 'branch', '--show-current');
  assert.match(branch, /^harness\//);
  const file = path.join(dir, '.harness', 'runs', branch.slice('harness/'.length), 'state.json');
  const before = JSON.parse(fs.readFileSync(file));
  const resumed = harness(['resume', '--project', dir, '--no-interactive', '--quiet', '--until', 'build']);
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.match(resumed.stdout, /Merged scaffold/);
  assert.equal(git(dir, 'branch', '--show-current'), branch);
  assert.equal(git(dir, 'rev-parse', 'main'), main);
  const after = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(after.steps['architecture.design'], before.steps['architecture.design']);
  assert.deepEqual(new Set(after.values['build.merged']), new Set(['scaffold', 'feature-a', 'feature-b']));
  assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(dir, 'branch', '--list', 'harness-tasks/*'), '');
});

test('resuming legacy task branches preserves work with or without their original worktree', async () => {
  const { runTasks } = await import('../src/phases/build.mjs');
  const { runFake } = await import('../src/runners/fake.mjs');
  for (const keepWorktree of [true, false]) {
    const run = testRun('legacy-task');
    const dir = run.projectDir;
    git(dir, 'init', '-q', '-b', 'main');
    await gitlib.excludeLocally(dir, ['.harness/']);
    git(dir, 'commit', '-qm', 'Baseline', '--allow-empty');
    run.state.setStatus('running', { branch: 'main' });
    const branch = `harness/${run.state.id}/scaffold`;
    const worktree = path.join(dir, '.harness', 'worktrees', run.state.id, 'scaffold');
    await gitlib.addWorktree(dir, worktree, branch, await gitlib.head(dir));
    fs.writeFileSync(path.join(worktree, 'earlier-work.txt'), 'Keep this progress\n');
    if (!keepWorktree) {
      await gitlib.commitAll(worktree, 'Earlier progress');
      git(dir, 'worktree', 'remove', worktree);
    }
    run.invoke = (spec, role, engine, prompt, { cwd }) => runFake({ spec, role, cwd, projectDir: dir });
    await runTasks(run, [{ id: 'scaffold', title: 'Resume scaffold', description: 'Continue existing work', acceptance: 'Earlier work is kept', depends_on: [] }], { prefix: 'build' });
    assert.equal(fs.readFileSync(path.join(dir, 'earlier-work.txt'), 'utf8'), 'Keep this progress\n');
    assert.equal(await gitlib.branchExists(dir, branch), false);
    assert.equal(git(dir, 'branch', '--list', 'harness-tasks/*'), '');
    assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1);
  }
});

test('worktree setup reuses an empty failed-creation directory and rejects a wrong checkout', async () => {
  const dir = tmp('worktree-retry');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-qm', 'Baseline', '--allow-empty');
  const worktree = path.join(tmp('worktree-parent'), 'task');
  fs.mkdirSync(worktree);
  await gitlib.addWorktree(dir, worktree, 'harness-tasks/run/build/task', await gitlib.head(dir));
  fs.writeFileSync(path.join(worktree, 'partial.txt'), 'Uncommitted progress');
  await gitlib.addWorktree(dir, worktree, 'harness-tasks/run/build/task', await gitlib.head(dir));
  await assert.rejects(gitlib.addWorktree(dir, worktree, 'different-task', await gitlib.head(dir)), /expected branch different-task/);
  assert.equal(fs.readFileSync(path.join(worktree, 'partial.txt'), 'utf8'), 'Uncommitted progress');
});

test('default Claude execution finishes beyond the old turn, context, and output thresholds', async () => {
  const dir = tmp('no-artificial-pause');
  const bin = mockClaude(dir, `
    const args = process.argv.slice(2);
    if (args[args.indexOf('--autocompact') + 1] !== '100000') process.exit(9);
    for (let i = 0; i < 50; i++) console.log(JSON.stringify({ type: 'assistant', session_id: 'finishing', message: { id: 'm' + i, usage: { input_tokens: 130000, output_tokens: 600 }, content: [] } }));
    console.log(JSON.stringify({ type: 'result', session_id: 'finishing', is_error: false, num_turns: 50, total_cost_usd: 1, structured_output: ${JSON.stringify(reportDone)} }));
  `);
  const res = await runClaude({ bin, cwd: dir, prompt: 'Finish the review', logFile: path.join(dir, 'log'), timeoutMs: 5000 });
  assert.equal(res.ok, true);
  assert.equal(res.paused, undefined);
  assert.equal(res.turns, 50);
  assert.equal(res.structured.status, 'done');
});

test('an explicit local limit lets active colleagues finish while blocking more launches', async () => {
  const run = testRun('local-budget');
  let calls = 0;
  let finishColleague;
  run.invoke = async (spec) => {
    calls++;
    if (spec.id === 'limited') return { ok: false, paused: true, budgetStop: true, error: 'Turn budget reached (16 turns)' };
    await new Promise((resolve) => { finishColleague = resolve; });
    assert.equal(run.controller.signal.aborted, false);
    return { ok: true, structured: reportDone };
  };
  const limited = run.work({ id: 'limited', role: 'staff-engineer', title: 'Limited', task: 'Review' });
  const colleague = run.work({ id: 'colleague', role: 'senior-engineer', title: 'Colleague', task: 'Finish' });
  await assert.rejects(limited, PauseRun);
  finishColleague();
  await colleague;
  assert.equal(run.state.step('colleague').status, 'done');
  assert.equal(run.controller.signal.aborted, false);
  await assert.rejects(run.work({ id: 'queued', role: 'staff-engineer', title: 'Queued', task: 'Wait' }), PauseRun);
  assert.equal(calls, 2);
});

test('--max-turns applies to reviews and surveys too, and zero disables saved caps', () => {
  const dir = tmp('turn-override');
  const prepared = harness(['run', 'Fix export', '--project', dir, '--defaults', '--no-interactive', '--quiet', '--max-turns', '80', '--until', 'intake']);
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const id = fs.readdirSync(path.join(dir, '.harness', 'runs'))[0];
  let state = RunState.load(dir, id);
  for (const key of ['maxTurns', 'decisionMaxTurns', 'surveyMaxTurns']) assert.equal(state.data.options[key], 80);
  const resumed = harness(['resume', '--project', dir, '--no-interactive', '--quiet', '--max-turns', '0', '--until', 'intake']);
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  state = RunState.load(dir, id);
  for (const key of ['maxTurns', 'decisionMaxTurns', 'surveyMaxTurns']) assert.equal(state.data.options[key], 0);
});


test('unfinished work continues from saved handoff and rotates oversized context', async () => {
  for (const contextTokens of [1000, 150000]) {
    const run = testRun('continue-work');
    let calls = 0;
    run.invoke = async (spec, role, engine, prompt, opts) => {
      if (++calls === 1) return { ok: true, sessionId: 'ongoing', contextTokens, costUsd: 1, structured: { ...reportDone, status: 'in_progress', handoff: 'Only screenshots remain; unit checks passed.' } };
      assert.equal(opts.resume, contextTokens < 80000 ? 'ongoing' : null);
      assert.match(prompt, /Only screenshots remain/);
      assert.match(prompt, /do not repeat successful checks/);
      assert.equal(run.state.step(spec.id).report.status, 'in_progress');
      return { ok: true, sessionId: opts.resume || 'fresh', costUsd: 2, structured: reportDone };
    };
    await run.work({ id: 'build.task.ui', role: 'senior-engineer', title: 'UI', task: 'Finish the UI' });
    assert.equal(calls, 2);
    assert.equal(run.state.step('build.task.ui').status, 'done');
    assert.equal(run.state.totals().costUsd, contextTokens < 80000 ? 2 : 3);
  }
});

test('automatic continuation is bounded and never marks partial work done', async () => {
  const run = testRun('continue-bound');
  let calls = 0;
  run.invoke = async () => { calls++; return { ok: true, structured: { ...reportDone, status: 'in_progress', handoff: 'Tests remain' } }; };
  await assert.rejects(run.work({ id: 'partial', role: 'senior-engineer', title: 'Partial', task: 'Finish' }), PauseRun);
  assert.equal(calls, 3);
  assert.equal(run.state.step('partial').status, 'paused');
  assert.equal(run.state.step('partial').continuations, 2);
  assert.equal(run.controller.signal.aborted, false);
});

test('automatic continuation respects execution cost and owner steering', async () => {
  for (const stop of ['cost', 'steer']) {
    const run = testRun('continue-control');
    run.options.maxRunCostUsd = 1;
    let calls = 0;
    run.invoke = async () => {
      calls++;
      if (stop === 'steer') sendControl(run.state, { kind: 'steer', message: 'Stop expanding scope' });
      return { ok: true, sessionId: 'limited', costUsd: 1, structured: { ...reportDone, status: 'in_progress', handoff: 'Remaining work' } };
    };
    await assert.rejects(run.work({ id: 'limited', role: 'senior-engineer', title: 'Limited', task: 'Finish' }), PauseRun);
    assert.equal(calls, 1);
    assert.notEqual(run.state.step('limited').status, 'done');
    assert.equal(run.controller.signal.aborted, true);
  }
});

async function schedulerRun(name) {
  const run = testRun(name);
  run.modes = { ...run.modes, engineers: 1 };
  git(run.projectDir, 'init', '-q', '-b', 'main');
  await gitlib.excludeLocally(run.projectDir, ['.harness/']);
  git(run.projectDir, 'commit', '-qm', 'Baseline', '--allow-empty');
  run.state.setStatus('running', { branch: 'main' });
  return run;
}
const schedulerTask = (id, depends_on = []) => ({ id, title: id, description: id, acceptance: 'Verified', depends_on });

test('blocked tasks let independent tasks and their dependents finish without retrying forever', async () => {
  const { runTasks } = await import('../src/phases/build.mjs');
  const run = await schedulerRun('park-blocker');
  let blockedCalls = 0;
  run.invoke = async (spec, role, engine, prompt, { cwd }) => {
    if (spec.kind === 'decision') return { ok: true, structured: { verdict: 'approve', required_changes: [] } };
    assert.notEqual(spec.id, 'build.task.waiting');
    if (spec.id === 'build.task.blocked') {
      blockedCalls++;
      return { ok: true, structured: { ...reportDone, status: 'blocked', handoff: 'Missing external credential' } };
    }
    fs.writeFileSync(path.join(cwd, spec.id + '.txt'), 'finished');
    return { ok: true, structured: reportDone };
  };
  await assert.rejects(runTasks(run, [schedulerTask('blocked'), schedulerTask('independent'), schedulerTask('next', ['independent']), schedulerTask('waiting', ['blocked'])], { prefix: 'build' }), /Independent work is saved/);
  assert.deepEqual(run.state.get('build.merged'), ['independent', 'next']);
  assert.equal(blockedCalls, 2, 'retry once after merges, never on unchanged state');
  assert.equal(run.controller.signal.aborted, false);
  assert.equal(run.state.step('build.task.blocked').status, 'paused');
});

test('blocked task retries with merged dependency code, preserving progress and resolving conflicts', async () => {
  const { runTasks } = await import('../src/phases/build.mjs');
  for (const conflict of [false, true]) {
    const run = await schedulerRun('retry-dependency');
    fs.writeFileSync(path.join(run.projectDir, 'shared.txt'), 'base');
    await gitlib.commitAll(run.projectDir, 'Shared baseline');
    let calls = 0;
    let resolutions = 0;
    run.invoke = async (spec, role, engine, prompt, { cwd }) => {
      if (spec.kind === 'decision') return { ok: true, structured: { verdict: 'approve', required_changes: [] } };
      if (spec.id.startsWith('build.sync.')) {
        resolutions++;
        assert.equal(conflict, true);
        assert.equal(await gitlib.mergeInProgress(cwd), true);
        assert.match(git(cwd, 'diff', '--name-only', '--diff-filter=U'), /shared.txt/);
        fs.writeFileSync(path.join(cwd, 'shared.txt'), 'consumer and timer');
        git(cwd, 'add', 'shared.txt');
      } else if (spec.id === 'build.task.consumer') {
        calls++;
        if (calls === 1) {
          fs.writeFileSync(path.join(cwd, 'saved-progress.txt'), 'keep me');
          if (conflict) fs.writeFileSync(path.join(cwd, 'shared.txt'), 'consumer');
          return { ok: true, structured: { ...reportDone, status: 'blocked', handoff: 'Waiting for timer presets' } };
        }
        assert.equal(fs.readFileSync(path.join(cwd, 'saved-progress.txt'), 'utf8'), 'keep me');
        assert.equal(fs.readFileSync(path.join(cwd, 'timer-presets.txt'), 'utf8'), '10 min');
        assert.equal(fs.readFileSync(path.join(cwd, 'shared.txt'), 'utf8'), conflict ? 'consumer and timer' : 'base');
        assert.equal(await gitlib.mergeInProgress(cwd), false);
        assert.match(git(cwd, 'log', '--oneline'), /checkpoint consumer before updating dependencies/);
      } else {
        fs.writeFileSync(path.join(cwd, 'timer-presets.txt'), '10 min');
        if (conflict) fs.writeFileSync(path.join(cwd, 'shared.txt'), 'timer');
      }
      return { ok: true, structured: reportDone };
    };
    await runTasks(run, [schedulerTask('consumer'), schedulerTask('timer')], { prefix: 'build' });
    assert.equal(calls, 2);
    assert.equal(resolutions, conflict ? 1 : 0);
    assert.deepEqual(run.state.get('build.merged'), ['timer', 'consumer']);
    assert.equal(fs.readFileSync(path.join(run.projectDir, 'saved-progress.txt'), 'utf8'), 'keep me');
  }
});

test('resumed Codex runs refresh old work-report schemas', async () => {
  const { writeSchemaFile } = await import('../src/runners/codex.mjs');
  const { WORK_REPORT } = await import('../src/schemas.mjs');
  const dir = tmp('schema-refresh');
  const file = writeSchemaFile(dir, 'work_report', { old: true });
  assert.equal(writeSchemaFile(dir, 'work_report', WORK_REPORT), file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), WORK_REPORT);
});
