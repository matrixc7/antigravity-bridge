import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_SESSIONS = 100;
export const MAX_CHANGED_SHARE = 0.5;

function writePrivateJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(data) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function paragraphsOf(systemInstruction) {
  const text = (systemInstruction?.parts || []).map((part) => part.text || '').join('\n\n');
  return text.split(/\n\s*\n/).filter((paragraph) => paragraph.trim());
}

function sameDeclaration(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function formatUpdateText(removed, added) {
  const sections = [
    'System instructions update from the host application. It takes precedence over ' +
      'the system instructions at the start of this conversation.',
  ];
  if (removed.length) {
    sections.push('These paragraphs of the system instructions no longer apply:', ...removed);
  }
  if (added.length) {
    sections.push(
      removed.length ? 'They are replaced by:' : 'Additional system instructions:',
      ...added
    );
  }
  return sections.join('\n\n');
}

/**
 * Computes a single contiguous paragraph diff (`removed` / `added`) between
 * `base` and `current`, or returns `undefined` when the prompt changed too
 * extensively (> 50% of base paragraphs) to be represented as an incremental
 * update.
 */
export function systemDifference(base, current) {
  if (!base.length) return undefined;
  let start = 0;
  while (start < base.length && start < current.length && base[start] === current[start]) {
    start += 1;
  }
  let end = 0;
  while (
    end < base.length - start &&
    end < current.length - start &&
    base[base.length - 1 - end] === current[current.length - 1 - end]
  ) {
    end += 1;
  }
  const removed = base.slice(start, base.length - end);
  const added = current.slice(start, current.length - end);
  if (removed.length + added.length > MAX_CHANGED_SHARE * base.length) {
    return undefined;
  }
  return { removed, added };
}

/**
 * Stabilizes the cacheable prefix for OpenAI Responses requests across plan /
 * execute mode switches:
 * - Maintains a stable per-model tool superset in first-seen order and names
 *   only the currently offered tools via `allowedTools` (`tool_choice: allowed_tools`).
 * - Pins the session's initial system prompt and expresses small paragraph
 *   diffs as a trailing `developer` update message.
 */
export class PromptStability {
  constructor(filePath, { logger = console } = {}) {
    this.file = filePath || null;
    this.logger = logger;
    this.catalogs = {};
    this.sessions = new Map();
    if (this.file && fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.catalogs = parsed;
        }
      } catch (err) {
        this.logger?.error?.(
          `[antigravity-bridge] Failed to load tool stability catalog ${this.file} (${err.message}); starting fresh.`
        );
      }
    }
  }

  stableTools(catalogKey, declarations, now = Date.now()) {
    const catalog = (this.catalogs[catalogKey] ||= []);
    let changed = false;
    for (const declaration of declarations) {
      const entry = catalog.find((item) => item.declaration?.name === declaration.name);
      if (!entry) {
        catalog.push({ declaration, seenAt: now });
        changed = true;
      } else {
        if (!sameDeclaration(entry.declaration, declaration)) {
          entry.declaration = declaration;
          changed = true;
        }
        entry.seenAt = now;
      }
    }
    const kept = catalog.filter((item) => now - item.seenAt <= TOOL_TTL_MS);
    if (kept.length !== catalog.length) changed = true;
    this.catalogs[catalogKey] = kept;
    if (changed) this.save();
    return kept.map((item) => item.declaration);
  }

  stableSystem(sessionId, systemInstruction) {
    if (!sessionId || !systemInstruction) return { systemInstruction };
    const current = paragraphsOf(systemInstruction);
    const base = this.sessions.get(sessionId);
    if (base) {
      const diff = systemDifference(base.paragraphs, current);
      if (diff) {
        this.touch(sessionId, base);
        if (!diff.removed.length && !diff.added.length) {
          return { systemInstruction: base.systemInstruction };
        }
        return {
          systemInstruction: base.systemInstruction,
          update: formatUpdateText(diff.removed, diff.added),
        };
      }
    }
    this.touch(sessionId, { systemInstruction, paragraphs: current });
    return { systemInstruction };
  }

  apply(catalogKey, request, { now = Date.now() } = {}) {
    const toolGroups = request.tools || [];
    if (toolGroups.some((group) => !Array.isArray(group.functionDeclarations))) {
      return { request };
    }
    const offered = toolGroups.flatMap((group) => group.functionDeclarations || []);
    const tools = this.stableTools(catalogKey, offered, now);
    const { systemInstruction, update } = this.stableSystem(
      request.sessionId,
      request.systemInstruction
    );
    return {
      request: {
        ...request,
        systemInstruction,
        tools: tools.length ? [{ functionDeclarations: tools }] : undefined,
      },
      allowedTools: [...new Set(offered.map((declaration) => declaration.name).filter(Boolean))],
      systemUpdate: update,
    };
  }

  touch(sessionId, value) {
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, value);
    if (this.sessions.size > MAX_SESSIONS) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
  }

  save() {
    if (!this.file) return;
    try {
      writePrivateJsonAtomic(this.file, this.catalogs);
    } catch (err) {
      this.logger?.error?.(
        `[antigravity-bridge] Unable to persist tool stability catalog: ${err.message}`
      );
    }
  }
}
