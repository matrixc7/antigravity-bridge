import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HEADING = /^#{1,4} [A-Za-z][A-Za-z0-9 _/-]{0,60}$/;
const TAG = /^<\/?([a-z][a-z0-9_-]{0,40})>/;
const MAX_VARIANTS = 16;
const MAX_CALLS = 200;

export function digest(...values) {
  const hash = crypto.createHash('sha256');
  for (const value of values) {
    hash.update(JSON.stringify(value ?? null)).update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

function labelOf(paragraph) {
  const first = paragraph.trimStart().split('\n', 1)[0].trim();
  if (HEADING.test(first)) return first;
  return first.match(TAG)?.[0];
}

export function systemSections(systemInstruction) {
  const text = (systemInstruction?.parts || []).map((part) => part.text || '').join('\n\n');
  return text
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim())
    .map((paragraph) => {
      const section = { hash: digest(paragraph).slice(0, 8), length: paragraph.length };
      const label = labelOf(paragraph);
      if (label) section.label = label;
      return section;
    });
}

export function toolList(tools) {
  return (tools || [])
    .flatMap((group) => group.functionDeclarations || [])
    .map((declaration) => ({ name: declaration.name, hash: digest(declaration).slice(0, 8) }));
}

export function prefixShape(request) {
  return {
    system: digest(request?.systemInstruction),
    tools: digest(request?.tools),
    systemSections: systemSections(request?.systemInstruction),
    toolList: toolList(request?.tools),
  };
}

function withVariant(variants = {}, hash, description) {
  const copy = { ...variants };
  delete copy[hash];
  return Object.fromEntries([...Object.entries(copy), [hash, description]].slice(-MAX_VARIANTS));
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function writePrivateAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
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

/**
 * Privacy-preserving diagnostics recorder.
 * Never persists prompt text, message content, tool arguments, headers, or credentials.
 * Only writes hashed section/tool fingerprints, role skeletons, and token/cache metrics (0600).
 */
export class Diagnostics {
  constructor(dataDir, { enabled = true, logger = console } = {}) {
    this.enabled = Boolean(enabled);
    this.dataDir = dataDir || null;
    this.logger = logger;
    this.summaryFile = this.dataDir ? path.join(this.dataDir, 'bridge-summary.json') : null;
    this.callsFile = this.dataDir ? path.join(this.dataDir, 'external-calls.jsonl') : null;
    this.entries = new Map();
    this.loggedVariants = new Set();
    this.timer = null;

    if (this.enabled && this.callsFile) {
      this._safeWrite(() => {
        ensurePrivateDir(this.dataDir);
        const fd = fs.openSync(this.callsFile, 'a', 0o600);
        fs.closeSync(fd);
        fs.chmodSync(this.callsFile, 0o600);
      });
    }
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  _safeWrite(fn) {
    try {
      fn();
    } catch (err) {
      this.logger?.error?.(`[antigravity-bridge] Diagnostics write failed: ${err.message}`);
    }
  }

  _entry(method, urlPath) {
    const parsed = new URL(urlPath, 'http://localhost');
    const key = `${method} ${parsed.pathname}`;
    if (!this.entries.has(key)) {
      this.entries.set(key, {
        method,
        path: parsed.pathname,
        count: 0,
        models: {},
        statuses: {},
      });
    }
    return this.entries.get(key);
  }

  record({ method, url, model, status }) {
    if (!this.enabled) return;
    const entry = this._entry(method, url);
    entry.count += 1;
    if (model) entry.models[model] = (entry.models[model] || 0) + 1;
    entry.statuses[status] = (entry.statuses[status] || 0) + 1;
    this.scheduleWrite();
  }

  outline(url, contents) {
    if (!this.enabled) return;
    const entry = this._entry('POST', url);
    const ids = new Map();
    const skeleton = (contents || []).map(
      (content) =>
        `${content.role || 'unknown'}: ` +
        (content.parts || [])
          .map((part) => {
            if (part.functionCall) {
              const { id, name } = part.functionCall;
              if (id) ids.set(id, `c${ids.size + 1}`);
              return `call(${name}${id ? `#${ids.get(id)}` : ''}${part.thoughtSignature ? ',sig' : ''})`;
            }
            if (part.functionResponse) {
              const { id, name } = part.functionResponse;
              return `result(${name}${id ? `#${ids.get(id) || 'unknown'}` : ''})`;
            }
            if (part.thought) return 'thought';
            if (typeof part.text === 'string') return 'text';
            if (part.inlineData) return `inline(${part.inlineData.mimeType || 'binary'})`;
            return Object.keys(part).join('+');
          })
          .join(', ')
    );
    entry.recentOutlines = [...(entry.recentOutlines || []), skeleton].slice(-3);
    this.scheduleWrite();
  }

  externalCall(
    url,
    {
      model,
      protocol,
      provider,
      usage,
      session,
      requestType,
      userTurns,
      shape,
      systemUpdate,
      cacheWriteTokens,
      latencyMs,
      status,
    }
  ) {
    if (!this.enabled) return;
    const entry = this._entry('POST', url);
    const totals = (entry.cache ??= { promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, hitRate: 0 });
    totals.promptTokens += usage?.promptTokenCount || 0;
    totals.cachedTokens += usage?.cachedContentTokenCount || 0;
    totals.cacheWriteTokens += cacheWriteTokens || 0;
    totals.hitRate = totals.promptTokens
      ? Number((totals.cachedTokens / totals.promptTokens).toFixed(3))
      : 0;

    if (shape) {
      entry.systemVariants = withVariant(entry.systemVariants, shape.system, shape.systemSections);
      entry.toolVariants = withVariant(entry.toolVariants, shape.tools, shape.toolList);
    }

    const call = {
      at: new Date().toISOString(),
      model,
      protocol,
      provider,
      status,
      session,
      requestType,
      userTurns,
      system: shape?.system,
      tools: shape?.tools,
      systemUpdate: Boolean(systemUpdate),
      promptTokens: usage?.promptTokenCount ?? 0,
      cachedTokens: usage?.cachedContentTokenCount ?? 0,
      cacheWriteTokens: cacheWriteTokens ?? 0,
      outputTokens: usage?.candidatesTokenCount ?? 0,
      thoughtsTokens: usage?.thoughtsTokenCount ?? 0,
      latencyMs,
    };
    entry.recentCalls = [...(entry.recentCalls || []), call].slice(-MAX_CALLS);

    if (this.callsFile) {
      const lines = [];
      if (shape) {
        for (const [kind, hash, description] of [
          ['system', shape.system, shape.systemSections],
          ['tools', shape.tools, shape.toolList],
        ]) {
          if (!this.loggedVariants.has(kind + hash)) {
            this.loggedVariants.add(kind + hash);
            lines.push({ variant: kind, hash, description });
          }
        }
      }
      lines.push({ path: url, ...call });
      this._safeWrite(() => {
        ensurePrivateDir(this.dataDir);
        fs.appendFileSync(
          this.callsFile,
          lines.map((line) => JSON.stringify(line) + '\n').join(''),
          { mode: 0o600 }
        );
      });
    }
    this.scheduleWrite();
  }

  snapshot() {
    return [...this.entries.values()].sort((a, b) => b.count - a.count);
  }

  scheduleWrite() {
    if (!this.enabled || !this.summaryFile || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, 500);
    this.timer.unref();
  }

  write() {
    if (!this.enabled || !this.summaryFile) return;
    const payload = JSON.stringify({ updatedAt: new Date().toISOString(), endpoints: this.snapshot() }, null, 2) + '\n';
    this._safeWrite(() => writePrivateAtomic(this.summaryFile, payload));
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.write();
  }
}
