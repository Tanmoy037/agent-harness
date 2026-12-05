import fs from 'node:fs';
import path from 'node:path';
import { HARNESS_HOME, c, truncate, formatDuration, writeJson, Semaphore, Mutex, HarnessError } from './util.mjs';
import { banner, info, ok, warn, fail } from './ui.mjs';
import { getRole, resolveEngine, claudeRoleDir, codexRoleDir } from './team.mjs';
import { claudePermissions, codexPermissions, agentEnv } from './permissions.mjs';
import { runClaude } from './runners/claude.mjs';
import { runCodex, writeSchemaFile } from './runners/codex.mjs';
import { WORK_REPORT, REVIEW, ANSWERS } from './schemas.mjs';
import { needsHuman, describeModes } from './modes.mjs';
import * as memory from './memory.mjs';
import { commitAll } from './git.mjs';
import { pendingControl } from './control.mjs';

/** The run cannot continue right now, but nothing is lost: `harness resume` picks it up. */
export class PauseRun extends Error {}

/** An unfinished assignment does not cancel independent colleagues. */
export class AssignmentPaused extends PauseRun {}

const LIMIT_PATTERN = /(usage|session|weekly|rate)[ -]limit|hit your limit|quota|overloaded|too many requests/i;
const MAX_QUESTION_ROUNDS = 2;
const MAX_CONTINUATIONS = 2;

const DEFAULT_OPTIONS = {
  stepTimeoutMin: 20,
  surveyTimeoutMin: 10,
  reviewRounds: 2,
  verifyLoops: 3,
  codeReviewRounds: 2,
  intakeRounds: 3,
  surveyRounds: 1,
  maxAreas: 4,
  // Task complexity varies too much for a universal turn/output cutoff. Keep
  // these opt-in; compact context instead of interrupting ordinary progress.
  maxTurns: 0,
  surveyMaxTurns: null,
  decisionMaxTurns: null,
  autoCompactTokens: 100000,
  maxContextTokens: 0,
  maxOutputTokens: 0,
  maxRunCostUsd: 30,
  maxRunMinutes: 90,
  allowSubagents: false,
  redesign: false,
  staggerMs: 4000,
  quiet: false,
};

/**
 * One run of the team on one request. Phases call `work` (an agent does something and
 * reports) and `decide` (the director returns a decision). Both are memoised in the run
 * state, so a resumed run continues from the first unfinished step.
 */
export class Run {
  constructor({ projectDir, state, team, modes, ui, options = {} }) {
    this.projectDir = projectDir;
    this.state = state;
    this.team = team;
    this.modes = modes;
    this.ui = ui;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    // Claude sessions share the subscription limit; starts are staggered to avoid burst throttling.
    this.claudeSlots = new Semaphore(modes.engineers + 2, this.options.staggerMs);
    this.codexSlots = new Semaphore(3, 1500);
    this.gitLock = new Mutex();
    this.portCounter = 0;
    this.docsDir = state.data.docsDir;
    this.controller = new AbortController();
    this.started = Date.now();
    this.startCost = state.totals().costUsd;
  }

  checkControl(launch = false) {
    if (this.controller.signal.aborted) throw new PauseRun(String(this.controller.signal.reason));
    if (pendingControl(this.state).length) {
      this.controller.abort('Owner instruction received');
      throw new PauseRun('Owner instruction received');
    }
    if (this.options.maxRunCostUsd && this.state.totals().costUsd - this.startCost >= this.options.maxRunCostUsd) {
      this.controller.abort('Execution cost budget reached. Progress is saved; resume when ready.');
      throw new PauseRun(String(this.controller.signal.reason));
    }
    if (this.options.maxRunMinutes && Date.now() - this.started >= this.options.maxRunMinutes * 60000) {
      this.controller.abort('Run time budget reached. Progress is saved; resume when ready.');
      throw new PauseRun(String(this.controller.signal.reason));
    }
    // A local assignment limit prevents more launches but lets already-running
    // colleagues finish and save their reports. Owner/global stops still abort all.
    if (launch && this.assignmentPauseReason) throw new PauseRun(this.assignmentPauseReason);
  }

  checkpointFile(id) {
    return path.join(this.state.dir, 'checkpoints', `${id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.md`);
  }

  /** Path of a team document, relative to the product folder (this is what agents are told). */
  doc(rel) {
    return path.posix.join(this.docsDir, rel);
  }

  abs(rel) {
    return path.join(this.projectDir, rel);
  }

  docExists(rel) {
    return fs.existsSync(this.abs(this.doc(rel)));
  }

  hasKnowledge() {
    return this.docExists('knowledge/INDEX.md');
  }

  log(msg) {
    if (!this.options.quiet) console.log(msg);
  }

  // ---------------------------------------------------------------- prompts

  buildPrompt(spec, role, engine, cwd, port) {
    const lines = [
      `# Assignment: ${spec.title}`,
      '',
      `You are the ${role.title} on this team. Run id: ${this.state.id}.`,
      '',
      `- Product folder: ${this.projectDir}`,
      `- Your working directory: ${cwd}`,
      `- Team documents: ${this.abs(this.docsDir)} (paths below are relative to the product folder unless absolute)`,
      `- Harness tools: ${path.join(HARNESS_HOME, 'tools')}`,
      `- Port reserved for you: ${port} (use it for any local server you start, and stop the server when you finish)`,
    ];
    if (engine.kind === 'codex') {
      lines.push('- Your shell starts in your role folder, not the product folder. Use absolute paths under the product folder for everything you read or write.');
    }
    lines.push('', '## What the owner asked for', this.state.data.request.trim());
    if (this.state.data.instructions?.length) {
      lines.push('', '## Latest owner instructions (take precedence over the original scope)',
        ...this.state.data.instructions.map((c) => `- ${c.message}`));
    }
    const previous = this.state.step(spec.id)?.report ?? (spec.resumeFrom && this.state.step(spec.resumeFrom)?.report);
    if (previous) lines.push('', '## Previous handoff', truncate(JSON.stringify(previous), 6000));
    const lastText = this.state.step(spec.id)?.lastText;
    if (lastText) lines.push('', '## Last recorded progress (verify against the files)', lastText);
    const checkpoint = this.checkpointFile(spec.id);
    lines.push('', '## Work discipline',
      'First inspect existing deliverables, relevant git changes, and the checkpoint below if it exists. Reuse verified work; finish only what is missing. Never recreate an artifact just because this is a new session.',
      'Answer the specific assignment. Search for symbols and read targeted ranges; do not dump directories, whole large files, generated assets, lockfiles, vendor code, or full logs into context. Start with a representative example and expand only for a concrete unanswered question.',
      'Keep handoffs concise: decisions, file/symbol references, verification results, and remaining work. Do not copy source code into reports. Read only relevant sections of listed documents. Do not run unrelated audits, research, redesigns or tests.',
      'Share verification evidence: record the tested revision or working-tree state, command, outcome and output path. Reuse reliable passing checks on unchanged code and environment; repeat affected checks after changes, or checks whose evidence is absent or inconsistent. Do not reinstall dependencies or recapture screenshots just because another role starts. Required integration and release gates still apply.',
      'Stop when the assignment and its relevant checks are complete. Additional polish or unrelated defects go in the handoff, not another work loop.',
      'Finish ordinary remaining work (implementation, tests, browser checks, screenshots) yourself. If returning before completion, use status in_progress with a precise next action; the harness can continue from your checkpoint. Reserve blocked for a concrete obstacle you cannot resolve within your authority, and identify the missing dependency or access. Complete all independent work before reporting blocked. Never mark unfinished or unverified acceptance criteria done.',
      this.options.allowSubagents ? 'Delegate only a narrow, independent question; require a short answer.' : 'The harness assigns specialists. Do not spawn nested agents or invoke another model CLI.',
      spec.kind === 'decision' ? 'Return a concise decision; do not create checkpoints or edit files.' : `Checkpoint: ${checkpoint}. Update this short file after each meaningful milestone (at least every five tool calls): completed work, exact files, checks already run and results, remaining work, next action. Keep it under 40 lines. Write partial deliverables early so an interruption loses no completed work.`,
      `This assignment has a bounded execution window (at most ${spec.id.startsWith('survey.') ? this.options.surveyTimeoutMin : this.options.stepTimeoutMin} minutes). Prefer a useful, accurate scoped result over exhaustive coverage. Mark unknowns explicitly.`);

    if (this.hasKnowledge() && !spec.skipKnowledge) {
      lines.push(
        '',
        '## Existing product',
        `This is an existing codebase. The team's map of it is in ${this.doc('knowledge/')}. Read ${this.doc('knowledge/INDEX.md')} before anything else, then the area documents it points to for the parts you will touch. Follow the conventions recorded there. If you find the map wrong or missing something you needed, fix the relevant knowledge document as part of your work and say so in your report.`,
      );
    }

    lines.push('', '## Your task', spec.task.trim());
    if (spec.readFirst?.length) lines.push('', '## Read first', ...spec.readFirst.map((p) => `- ${p}`));
    if (spec.deliver?.length) lines.push('', '## Deliver', ...spec.deliver.map((p) => `- ${p}`));
    if (spec.feedback) lines.push('', '## Feedback to address', spec.feedback.trim());

    if (spec.memory !== false) {
      const recalled = memory.recall({ role: role.id, projectDir: this.projectDir });
      if (recalled) lines.push('', recalled);
    }

    lines.push('', '## Run settings', describeModes(this.modes));
    if (spec.kind === 'decision') {
      lines.push('', '## Reporting', 'This is a decision. Do not change any files. Return your decision in the required format, grounded in what you actually read.');
    } else {
      lines.push(
        '',
        '## Reporting',
        'Finish with your report in the required format, as described in the team handbook: what you did, the files you wrote, what you verified and how, findings, lessons, and what the next person needs to know.',
      );
    }
    lines.push('', '## Scope boundary (applies to broad role and skill checklists)',
      'Scale each checklist to this request. An unchanged subsystem needs a reference, not a new document or audit. Do not add requirements, infrastructure, features, or launch work that the owner did not request. Reuse existing documents and checks, updating only affected sections. For research, answer at most three decision-relevant questions and stop when evidence is sufficient. Keep each planning document under 1000 words unless precise contracts genuinely require more.');
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- execution

  async invoke(spec, role, engine, prompt, { resume, cwd, port, attempt }) {
    const stepId = spec.id;
    const logFile = this.state.logFile(attempt ? `${stepId}.retry${attempt}` : stepId);
    this.state.setStep(stepId, { activeLog: path.basename(logFile), activeLogOffset: fs.existsSync(logFile) ? fs.statSync(logFile).size : 0, steeringPending: false });
    const tag = c.dim(`[${role.id}]`);
    const onActivity = this.options.quiet ? undefined : (line) => console.log(`${tag} ${c.dim(line)}`);
    const timeoutMs = Math.min(spec.timeoutMin ?? this.options.stepTimeoutMin, this.options.stepTimeoutMin) * 60_000;
    const onProgress = (progress) => {
      if (progress.sessionId) {
        this.state.setStep(spec.id, { sessionId: progress.sessionId, contextTokens: progress.contextTokens, turns: progress.turns, usage: progress.usage, ...(progress.lastText ? { lastText: progress.lastText } : {}) });
        if (engine.kind === 'claude') this.state.recordSession(progress.sessionId, progress);
      }
    };
    const schema = spec.schema ?? WORK_REPORT;
    // Credentials and git push only reach the approved deploy step.
    const baseEnv = agentEnv({ goliveUnlocked: Boolean(spec.goliveUnlocked) });
    const env = {
      HARNESS_HOME,
      HARNESS_PROJECT: this.projectDir,
      HARNESS_DOCS: this.abs(this.docsDir),
      HARNESS_RUN: this.state.id,
      HARNESS_MEMORY_DIR: memory.MEMORY_DIR,
      PORT: String(port),
      // playwright-cli and the other browser tools the harness ships are on the agents' PATH.
      PATH: `${path.join(HARNESS_HOME, 'tools', 'node_modules', '.bin')}${path.delimiter}${baseEnv.PATH ?? ''}`,
    };

    // Test mode: exercise the orchestration without calling any model.
    if (process.env.HARNESS_FAKE_AGENTS) {
      const { runFake } = await import('./runners/fake.mjs');
      return runFake({ spec, role, cwd, projectDir: this.projectDir });
    }

    if (engine.kind === 'claude') {
      const perms = claudePermissions({
        access: this.modes.access,
        goliveUnlocked: Boolean(spec.goliveUnlocked),
        readOnly: spec.kind === 'decision',
      });
      const settingsFile = path.join(this.state.dir, 'settings', `${stepId.replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`);
      writeJson(settingsFile, perms.settings);
      return this.claudeSlots.run(() => {
        this.checkControl(true);
        return runClaude({
          prompt,
          cwd,
          model: engine.model,
          effort: engine.effort,
          pluginDir: claudeRoleDir(role.id),
          systemPromptFile: path.join(claudeRoleDir(role.id), 'system-prompt.md'),
          permissionMode: perms.permissionMode,
          settingsFile,
          schema,
          resume,
          addDirs: [...new Set([this.projectDir, path.join(HARNESS_HOME, 'tools'), memory.MEMORY_DIR])].filter((d) => d !== cwd && fs.existsSync(d)),
          env,
          baseEnv,
          logFile,
          onActivity,
          timeoutMs,
          signal: this.controller.signal,
          onProgress,
          maxTurns: (spec.kind === 'decision' ? this.options.decisionMaxTurns : (spec.id.startsWith('survey.') ? this.options.surveyMaxTurns : null)) ?? this.options.maxTurns,
          autoCompactTokens: this.options.autoCompactTokens,
          maxContextTokens: this.options.maxContextTokens,
          maxOutputTokens: this.options.maxOutputTokens,
          allowSubagents: this.options.allowSubagents,
        });
      });
    }

    const perms = codexPermissions({ access: this.modes.access, write: spec.kind !== 'decision' });
    const schemaFile = writeSchemaFile(path.join(this.state.dir, 'schemas'), spec.schemaName ?? (spec.schema ? stepId.replace(/[^a-zA-Z0-9]+/g, '_') : 'work_report'), schema);
    return this.codexSlots.run(() => {
      this.checkControl(true);
      return runCodex({
        prompt,
        roleDir: codexRoleDir(role.id),
        projectDir: this.projectDir,
        model: engine.model || undefined,
        effort: engine.effort,
        sandbox: perms.sandbox,
        network: perms.network,
        schemaFile,
        resume,
        env,
        baseEnv,
        logFile,
        onActivity,
        timeoutMs,
        signal: this.controller.signal,
        onProgress,
      });
    });
  }

  /** Run one step to a structured result, with one retry and the question-answer loop. */
  async exec(spec) { // synup-ignore: method name, not eval/exec
    this.checkControl(true);
    const done = this.state.step(spec.id);
    if (done?.status === 'done') {
      const missing = (spec.deliver ?? []).map((p) => p.split(' ')[0])
        .filter((p) => !p.includes('<') && !fs.existsSync(this.abs(p)));
      if (!missing.length) return done.report;
      this.log(`Repairing missing deliverables for ${spec.id}: ${missing.join(', ')}`);
    }

    const role = getRole(this.team, spec.role);
    const engine = resolveEngine(this.team, role, this.modes);
    const cwd = engine.kind === 'codex' ? codexRoleDir(role.id) : (spec.cwd ?? this.projectDir);
    const port = 4100 + (this.portCounter++ % 80) * 10;
    const started = Date.now();
    const label = `${c.bold(role.title)} ${c.dim('·')} ${spec.title}`;
    this.log(`${c.cyan('▶')} ${label}`);

    let resume = null;
    if (done?.sessionId && done.engine === engine.kind) resume = done.sessionId; // interrupted step: pick the session back up
    // New assignments use the previous short report and files, not a growing transcript.
    // Interrupted assignments resume only while the saved context remains bounded.
    const resumeContextLimit = this.options.maxContextTokens || this.options.autoCompactTokens;
    if (resume && resumeContextLimit && (done.contextTokens ?? this.state.data.sessions?.[resume]?.contextTokens ?? 0) >= resumeContextLimit * 0.8) resume = null;
    fs.mkdirSync(path.dirname(this.checkpointFile(spec.id)), { recursive: true });
    this.state.setStep(spec.id, { status: 'running', role: role.id, title: spec.title, engine: engine.kind, startedAt: new Date().toISOString() });

    let prompt = this.buildPrompt(spec, role, engine, cwd, port);
    if (done?.sessionId && resume === done.sessionId) {
      prompt = `The harness was interrupted while you were working on this assignment. Check what you already completed, finish the rest, and return your report.\n\n${prompt}`;
    }

    let res;
    let cost = done?.costUsd ?? 0;
    let elapsed = done?.durationMs ?? 0;
    let questionRounds = 0;
    let continuations = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        this.checkControl(true);
      } catch (error) {
        this.state.setStep(spec.id, { status: 'paused', error: error.message });
        throw error;
      }
      this.state.setStep(spec.id, { invocations: (this.state.step(spec.id)?.invocations ?? 0) + 1 });
      const sessionCosts = Object.fromEntries(Object.entries(this.state.data.sessions ?? {}).map(([id, s]) => [id, s.costUsd ?? 0]));
      res = await this.invoke(spec, role, engine, prompt, { resume, cwd, port, attempt });
      if (engine.kind === 'claude' && res.sessionId && res.costUsd !== undefined) {
        const previousCost = sessionCosts[res.sessionId] ?? 0;
        // onProgress may already have persisted the cumulative session total.
        this.state.recordSession(res.sessionId, { costUsd: res.costUsd, contextTokens: res.contextTokens });
        cost += Math.max(0, res.costUsd - previousCost);
      } else cost += res.costUsd ?? 0;
      if (res.sessionId) this.state.setStep(spec.id, { sessionId: res.sessionId });
      this.state.setStep(spec.id, { durationMs: elapsed + Date.now() - started, costUsd: cost, lastText: truncate(res.text, 2500) });

      if (pendingControl(this.state).length && !this.controller.signal.aborted) this.controller.abort('Owner instruction received');
      if (res.paused || this.controller.signal.aborted) {
        if (res.structured) this.state.setStep(spec.id, { report: res.structured });
        this.state.setStep(spec.id, { status: 'paused', steeringPending: pendingControl(this.state).some((c) => c.kind === 'steer'), error: res.error ?? String(this.controller.signal.reason) });
        if (!this.controller.signal.aborted) {
          if (res.budgetStop) this.assignmentPauseReason = res.error;
          else this.controller.abort(res.error);
        }
        throw new PauseRun(res.error ?? String(this.controller.signal.reason));
      }

      if (!res.ok || !res.structured) {
        const error = res.error ?? 'the agent finished without the required report';
        if (LIMIT_PATTERN.test(error)) {
          this.state.setStep(spec.id, { status: 'paused', error });
          this.controller.abort(`${role.title} hit a usage or rate limit`);
          throw new PauseRun(`${role.title} hit a usage or rate limit: ${truncate(error, 200)}`);
        }
        if (attempt >= 1) {
          this.state.setStep(spec.id, { status: 'failed', error, durationMs: Date.now() - started, costUsd: cost });
          fail(`${label} — ${truncate(error, 200)}`);
          this.controller.abort(`Step ${spec.id} failed`);
          throw new HarnessError(`Step "${spec.id}" failed: ${error}\nTranscript: ${this.state.logFile(spec.id)}`);
        }
        warn(`${role.title}: ${truncate(error, 160)} — retrying once`);
        if (res.sessionId) {
          resume = res.sessionId;
          prompt = `Your previous turn ended without the required report (${truncate(error, 200)}). Continue from where you stopped, finish the assignment, and return the report in the required format.`;
        }
        continue;
      }

      // An agent may stop to ask. The director answers what it can; the owner is asked only what only they can decide.
      const report = res.structured;
      // Save before any follow-up so an interruption cannot discard the handoff.
      this.state.setStep(spec.id, { report });
      if (spec.kind !== 'decision' && report.status === 'in_progress' && continuations < MAX_CONTINUATIONS) {
        continuations++;
        this.state.setStep(spec.id, { continuations: (this.state.step(spec.id)?.continuations ?? 0) + 1 });
        resume = res.sessionId ?? null;
        const contextTokens = res.contextTokens ?? this.state.step(spec.id)?.contextTokens ?? 0;
        if (resumeContextLimit && contextTokens >= resumeContextLimit * 0.8) resume = null;
        prompt = `Continue this same assignment from the saved checkpoint and existing files. Complete only the remaining work; do not repeat successful checks unless relevant code changed. This is automatic continuation ${continuations}/${MAX_CONTINUATIONS}. If an external dependency prevents completion, report blocked and name it precisely.\n\n${this.buildPrompt(spec, role, engine, cwd, port)}`;
        this.log(`Continuing ${spec.id} from its checkpoint (${continuations}/${MAX_CONTINUATIONS})`);
        attempt = -1;
        continue;
      }
      if (spec.kind !== 'decision' && report.status === 'needs_input' && report.questions?.length && questionRounds < MAX_QUESTION_ROUNDS) {
        questionRounds++;
        const answers = await this.answerQuestions(role, spec, report.questions, questionRounds);
        resume = res.sessionId;
        prompt = `Answers to your questions:\n\n${answers}\n\nContinue the assignment with these answers and return your report. If something is still unknown, choose the most reasonable option, record the assumption in your report, and finish.`;
        attempt = -1; // answering questions is not a failed attempt
        continue;
      }
      break;
    }

    const report = res.structured;
    const durationMs = elapsed + Date.now() - started;
    if (spec.kind !== 'decision' && report.status !== 'done') {
      this.state.setStep(spec.id, { status: 'paused', report, durationMs, costUsd: cost });
      throw new AssignmentPaused(`${role.title}: ${report.handoff || report.summary || 'Assignment incomplete'}`);
    }
    this.state.setStep(spec.id, {
      status: 'done',
      error: undefined,
      steeringPending: false,
      report,
      sessionId: res.sessionId,
      endedAt: new Date().toISOString(),
      durationMs,
      costUsd: cost,
      denials: res.denials?.length ? res.denials : undefined,
    });
    const phase = spec.id.split('.')[0];
    this.state.set(`last.${phase}.${role.id}`, spec.id);

    const summary = report.summary ?? report.understanding ?? '';
    ok(`${label} ${c.dim(`(${formatDuration(durationMs)}${cost ? `, ~$${cost.toFixed(2)}` : ''})`)}`);
    if (summary) this.log(c.dim(`  ${truncate(summary, 220)}`));
    if (report.status === 'blocked') warn(`${role.title} reports it is blocked: ${truncate(report.handoff || summary, 200)}`);
    if (res.denials?.length) this.log(c.dim(`  ${res.denials.length} action(s) were refused by the access rules`));
    return report;
  }

  /** An agent does work and reports. */
  work(spec) {
    return this.exec({ kind: 'work', ...spec }); // synup-ignore: method name, not eval/exec
  }

  /** The director (or another role) returns a decision without changing anything. */
  decide(spec) {
    return this.exec({ role: 'director', kind: 'decision', ...spec }); // synup-ignore: method name, not eval/exec
  }

  /** Run steps in parallel. All are allowed to finish (and be saved) before the first failure is raised. */
  async all(thunks) {
    const settled = await Promise.allSettled(thunks.map((fn) => fn()));
    const failed = settled.find((s) => s.status === 'rejected');
    if (failed) throw failed.reason;
    return settled.map((s) => s.value);
  }

  commit(message, dir = this.projectDir) {
    return this.gitLock.run(() => commitAll(dir, `[team] ${message}`));
  }

  // ---------------------------------------------------------------- collaboration

  async answerQuestions(role, spec, questions, round) {
    const list = questions.map((q, i) => `${i + 1}. ${q}`).join('\n');
    let answered = [];
    let forOwner = questions;

    if (role.id !== 'director') {
      const decision = await this.decide({
        id: `${spec.id}.questions.r${round}`,
        title: `Answer questions from the ${role.title}`,
        schema: ANSWERS,
        schemaName: 'answers',
        task: `The ${role.title} stopped work on "${spec.title}" to ask:\n\n${list}\n\nAnswer every question you can from the brief, the PRD, the team documents and your own judgment as the person accountable for the product. Put a question in ask_owner only when it is a real preference or business decision that only the owner can make and that a wrong guess would make expensive. Do not escalate what a competent product manager would simply decide.`,
        readFirst: [this.doc('product/brief.md'), this.doc('product/PRD.md')].filter((p) => fs.existsSync(this.abs(p))),
      });
      answered = decision.answers ?? [];
      forOwner = decision.ask_owner ?? [];
    }

    const out = answered.map((a) => `Q: ${a.question}\nA (from the director): ${a.answer}`);
    for (const question of forOwner) {
      let answer = '';
      if (this.ui.interactive) {
        answer = await this.ui.text(`${role.title} asks: ${question}`, { hint: 'Enter to let the team decide.' });
      }
      if (answer) {
        memory.remember('project', `Owner decision — ${truncate(question, 200)} → ${truncate(answer, 300)}`, {
          projectDir: this.projectDir,
          run: this.state.id,
          source: 'owner',
        });
        out.push(`Q: ${question}\nA (from the owner): ${answer}`);
      } else {
        out.push(`Q: ${question}\nA: The owner has not answered. Choose the most reasonable option and record it as an assumption.`);
      }
    }
    return out.join('\n\n');
  }

  /**
   * The director reviews a phase. On "revise", each named role gets the instructions and
   * reworks its output, then the director reviews again, up to the configured rounds.
   */
  async reviewLoop(phase, { title, artifacts = [], guidance = '', ownerFeedback = null, idSuffix = '' }) {
    let review;
    for (let round = 1; round <= this.options.reviewRounds; round++) {
      review = await this.decide({
        id: `${phase}.review${idSuffix}.r${round}`,
        title: `Review: ${title}${round > 1 ? ` (round ${round})` : ''}`,
        schema: REVIEW,
        schemaName: 'review',
        task: [
          `Review the team's work for: ${title}.`,
          guidance,
          ownerFeedback
            ? `The owner reviewed this and said:\n"""\n${ownerFeedback}\n"""\nTreat that as binding. Turn it into precise revision instructions for the right roles; your verdict must be "revise" unless the feedback needs no change.`
            : '',
          'Read the documents and, where it matters, the actual product files. Judge against the brief and PRD, the owner\'s stated preferences, and the quality bar in your role description. Approve only work you would put your name on.',
          'If you send work back, name the role and give specific, checkable instructions: what is wrong, where, and what "fixed" looks like. Do not ask for revisions that are matters of taste with no consequence.',
          round === this.options.reviewRounds ? 'This is the last review round for this phase: approve if the remaining issues are minor and list them under risks, otherwise revise.' : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        readFirst: artifacts,
      });
      this.state.event('review', { phase, round, verdict: review.verdict, revisions: review.revisions?.length ?? 0 });
      if (review.verdict === 'approve' || !review.revisions?.length) return { ...review, verdict: 'approve' };

      this.log(c.yellow(`↺ Director sent ${review.revisions.length} item(s) back: ${truncate(review.summary, 160)}`));
      const byRole = new Map();
      for (const r of review.revisions) byRole.set(r.role, [...(byRole.get(r.role) ?? []), r.instructions]);
      await this.all(
        [...byRole.entries()].map(([roleId, items]) => () =>
          this.work({
            id: `${phase}.revise${idSuffix}.r${round}.${roleId}`,
            role: roleId,
            title: `Revise after review: ${title}`,
            resumeFrom: this.state.get(`last.${phase}.${roleId}`),
            task: `The director reviewed "${title}" and sent the following back to you. Address every point, updating your documents and files in place, then verify the result.`,
            feedback: items.map((t, i) => `${i + 1}. ${t}`).join('\n'),
            readFirst: artifacts,
          }),
        ),
      );
      await this.commit(`revisions after review: ${title}`);
      ownerFeedback = null; // already turned into instructions
    }
    warn(`Review of "${title}" still has open points after ${this.options.reviewRounds} rounds; continuing and recording them as risks.`);
    this.state.event('review-unresolved', { phase, summary: review.summary });
    return review;
  }

  /**
   * An approval point. If the chosen approvals mode gives this gate to the owner, the run
   * waits for them; their feedback goes back through the director as revisions. Otherwise the
   * director's own review stands.
   */
  async gate(gate, { phase, title, summary, artifacts = [] }) {
    if (!needsHuman(this.modes, gate)) return { approved: true, by: 'director' };
    if (this.state.data.gates[gate]?.approved) return this.state.data.gates[gate];

    for (let round = 1; ; round++) {
      if (!this.ui.interactive) {
        this.state.data.gates[gate] = { approved: false, waiting: true };
        this.state.save();
        throw new PauseRun(`Waiting for your approval: ${title}. Run "harness resume" in a terminal to review it.`);
      }
      banner(`Your approval: ${title}`);
      if (summary) console.log(summary.trim());
      if (artifacts.length) {
        console.log(`\n${c.bold('Look at:')}`);
        for (const a of artifacts) console.log(`  ${this.abs(a)}`);
      }
      const answer = await this.ui.text('Type "yes" to approve, "stop" to pause the run, or say what should change.', { fallback: '' });
      if (/^(y|yes|approve|approved|ok|lgtm)$/i.test(answer)) {
        this.state.data.gates[gate] = { approved: true, by: 'owner', at: new Date().toISOString(), rounds: round };
        this.state.save();
        this.state.event('gate', { gate, approved: true, round });
        return this.state.data.gates[gate];
      }
      if (!answer || /^(stop|pause|quit|exit)$/i.test(answer)) {
        throw new PauseRun(`Paused at your approval point: ${title}. Run "harness resume" when you are ready.`);
      }
      // The owner's own words are the most valuable thing the team can learn from.
      memory.remember('owner', `At ${title}: ${answer}`, { run: this.state.id, project: path.basename(this.projectDir), source: 'owner' });
      this.state.event('gate', { gate, approved: false, round, feedback: answer });
      const review = await this.reviewLoop(phase, { title, artifacts, ownerFeedback: answer, idSuffix: `.owner${round}` });
      summary = review.note_to_owner || review.summary || summary;
    }
  }
}

export { DEFAULT_OPTIONS };
