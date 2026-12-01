import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
export const MAX_ENTRIES = 5000;
const AMBIGUOUS_CALL = Symbol('ambiguous-call');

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
    fs.writeFileSync(fd, JSON.stringify(data), 'utf8');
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

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function callDigestKey(call, scope) {
  return `${scope}|call:${sha256Hex(JSON.stringify([call.name, call.args ?? {}]))}`;
}

function thoughtKeysForConceal(part, scope, { turnThoughtText = '', turnAssistantText = '' } = {}) {
  const keys = [];
  const ownText = typeof part.text === 'string' ? part.text : '';
  if (ownText) {
    keys.push(`${scope}|thought:${sha256Hex(ownText)}`);
  } else if (turnThoughtText) {
    keys.push(`${scope}|thought:${sha256Hex(turnThoughtText)}`);
  }
  if (turnAssistantText && !ownText) {
    keys.push(`${scope}|thought-ctx:${sha256Hex(turnAssistantText)}`);
  }
  if (!keys.length) {
    keys.push(`${scope}|thought:${sha256Hex('')}`);
  }
  return keys;
}

function thoughtKeysForReveal(part, scope, { contentThoughtText = '', contentAssistantText = '' } = {}) {
  const keys = [];
  const ownText = typeof part.text === 'string' ? part.text : '';
  if (ownText) {
    keys.push(`${scope}|thought:${sha256Hex(ownText)}`);
  }
  if (contentThoughtText && contentThoughtText !== ownText) {
    keys.push(`${scope}|thought:${sha256Hex(contentThoughtText)}`);
  }
  if (contentAssistantText) {
    keys.push(`${scope}|thought-ctx:${sha256Hex(contentAssistantText)}`);
  }
  if (!ownText && !contentThoughtText && !contentAssistantText) {
    keys.push(`${scope}|thought:${sha256Hex('')}`);
  }
  return keys;
}

/**
 * Isolates provider-specific reasoning/thought signatures from the Antigravity
 * language server history.
 *
 * Outgoing chunks only expose Google's documented sentinel
 * `skip_thought_signature_validator`, while real provider signatures (OpenAI
 * encrypted reasoning, Anthropic signed thinking blocks, or third-party Gemini
 * thoughtSignature tokens) stay strictly in-process in a scoped LRU table and
 * are restored only when replaying to the matching scope. Any legacy on-disk
 * file from an older run is loaded once at startup and atomically cleared to
 * `[]` (`0600`) so assistant text and tool arguments are never persisted.
 */
export class SignatureStore {
  constructor(filePath, { maxEntries = MAX_ENTRIES, logger = console } = {}) {
    this.maxEntries = maxEntries;
    this.logger = logger;
    this.entries = new Map();
    if (filePath && fs.existsSync(filePath)) {
      let rawText = '';
      try {
        rawText = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(rawText);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
              this._put(item[0], item[1]);
            }
          }
        }
      } catch (err) {
        this.logger?.error?.(
          `[antigravity-bridge] Failed to read legacy signature store ${filePath} (${err.message}); starting fresh.`
        );
      }
      if (rawText.trim() !== '[]') {
        try {
          writePrivateJsonAtomic(filePath, []);
        } catch (err) {
          this.logger?.error?.(
            `[antigravity-bridge] Failed to clear legacy signature store ${filePath}: ${err.message}`
          );
        }
      }
    }
  }

  _put(key, value) {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  _get(key) {
    if (!this.entries.has(key)) return undefined;
    const value = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  /**
   * Replaces provider signatures on outgoing parts with `PLACEHOLDER_SIGNATURE`
   * and saves the real values locally under `scope`.
   */
  conceal(parts, scope = 'default', context = {}) {
    let changed = false;
    const chunkThoughtText = (parts || [])
      .filter((p) => p?.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    const chunkAssistantText = (parts || [])
      .filter((p) => !p?.thought && !p?.functionCall && typeof p?.text === 'string')
      .map((p) => p.text)
      .join('');
    const effectiveContext = {
      turnThoughtText: context.turnThoughtText || chunkThoughtText,
      turnAssistantText: context.turnAssistantText || chunkAssistantText,
    };
    for (const part of parts || []) {
      if (part.functionCall) {
        if (part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE) {
          if (part.functionCall.id) {
            this._put(`${scope}|id:${part.functionCall.id}`, part.thoughtSignature);
          }
          const dKey = callDigestKey(part.functionCall, scope);
          this._put(dKey, this.entries.has(dKey) ? AMBIGUOUS_CALL : part.thoughtSignature);
          changed = true;
        }
        part.thoughtSignature = PLACEHOLDER_SIGNATURE;
        continue;
      }
      if (part.thoughtSignature && part.thoughtSignature !== PLACEHOLDER_SIGNATURE) {
        for (const key of thoughtKeysForConceal(part, scope, effectiveContext)) {
          this._put(key, part.thoughtSignature);
        }
        part.thoughtSignature = PLACEHOLDER_SIGNATURE;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /**
   * Restores provider signatures matching `scope` in history before dispatching
   * to an external adapter. When `replaceForeignWithPlaceholder` is true (used
   * for external Gemini passthrough), foreign or missing signatures are replaced
   * with `PLACEHOLDER_SIGNATURE` so cross-model histories remain valid.
   */
  reveal(contents, scope = 'default', { replaceForeignWithPlaceholder = false } = {}) {
    const digestCounts = new Map();
    for (const content of contents || []) {
      for (const part of content.parts || []) {
        if (part.functionCall) {
          const dKey = callDigestKey(part.functionCall, scope);
          digestCounts.set(dKey, (digestCounts.get(dKey) || 0) + 1);
        }
      }
    }

    for (const content of contents || []) {
      const contentParts = content.parts || [];
      const contentThoughtText = contentParts
        .filter((p) => p?.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('');
      const contentAssistantText = contentParts
        .filter((p) => !p?.thought && !p?.functionCall && typeof p?.text === 'string')
        .map((p) => p.text)
        .join('');
      for (const part of contentParts) {
        if (part.functionCall) {
          if (part.thoughtSignature === PLACEHOLDER_SIGNATURE) {
            let found;
            if (part.functionCall.id) {
              found = this._get(`${scope}|id:${part.functionCall.id}`);
            } else {
              const dKey = callDigestKey(part.functionCall, scope);
              if (digestCounts.get(dKey) === 1) {
                found = this._get(dKey);
              }
            }
            if (typeof found === 'string') {
              part.thoughtSignature = found;
            } else if (!replaceForeignWithPlaceholder) {
              delete part.thoughtSignature;
            }
          } else if (part.thoughtSignature && replaceForeignWithPlaceholder) {
            // Foreign signature (e.g. from official Google Cloud Code) cannot be verified by another Gemini endpoint.
            part.thoughtSignature = PLACEHOLDER_SIGNATURE;
          }
          continue;
        }
        if (part.thoughtSignature === PLACEHOLDER_SIGNATURE) {
          const foundKey = thoughtKeysForReveal(part, scope, {
            contentThoughtText,
            contentAssistantText,
          }).find((item) => this.entries.has(item));
          if (foundKey) {
            part.thoughtSignature = this._get(foundKey);
          } else if (!replaceForeignWithPlaceholder) {
            delete part.thoughtSignature;
          }
        } else if (part.thoughtSignature && replaceForeignWithPlaceholder) {
          part.thoughtSignature = PLACEHOLDER_SIGNATURE;
        }
      }
    }
  }

  save() {
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }
}
