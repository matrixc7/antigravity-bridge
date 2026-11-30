import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
export const MAX_ENTRIES = 5000;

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

function callKeys(call, scope) {
  const digest = sha256Hex(JSON.stringify([call.name, call.args ?? {}]));
  return [
    call.id && `${scope}|id:${call.id}`,
    `${scope}|call:${digest}`,
  ].filter(Boolean);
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
 * thoughtSignature tokens) are persisted locally in a scoped LRU table (0600)
 * and restored only when replaying to the matching scope.
 */
export class SignatureStore {
  constructor(filePath, { maxEntries = MAX_ENTRIES, logger = console } = {}) {
    this.file = filePath || null;
    this.maxEntries = maxEntries;
    this.logger = logger;
    this.entries = new Map();
    if (this.file && fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
              this.entries.set(item[0], item[1]);
            }
          }
        }
      } catch (err) {
        this.logger?.error?.(
          `[antigravity-bridge] Failed to read signature store ${this.file} (${err.message}); starting fresh.`
        );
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
          for (const key of callKeys(part.functionCall, scope)) {
            this._put(key, part.thoughtSignature);
          }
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
            const foundKey = callKeys(part.functionCall, scope).find((item) => this.entries.has(item));
            if (foundKey) {
              part.thoughtSignature = this._get(foundKey);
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
    if (!this.file) return;
    try {
      writePrivateJsonAtomic(this.file, [...this.entries]);
    } catch (err) {
      this.logger?.error?.(`[antigravity-bridge] Unable to persist signature store: ${err.message}`);
    }
  }
}
