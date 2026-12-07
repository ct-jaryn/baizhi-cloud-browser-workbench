import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { AppError } from '../../contracts/index.ts';
import type { JsonObject } from '../../contracts/index.ts';

export const maxCheckpointBytes = 1024 * 1024;
const version = 1;
const headerLength = 29;
const encryptionUnavailable = () => new AppError('task_checkpoint_encryption_unavailable', '任务检查点加密密钥不可用。', 503);
const invalid = () => new AppError('task_checkpoint_invalid', '任务检查点格式无效。', 400);

export const checkpointCipherScope = (orgId: string, taskId: string, jobId: string) => [orgId, taskId, jobId];

export class CheckpointCipher {
  readonly #key?: Buffer;

  constructor(secret?: string) {
    if (secret === undefined) return;
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw encryptionUnavailable();
    this.#key = createHmac('sha256', secret).update('jaryn:task-execution-checkpoint:v1').digest();
  }

  encrypt(scope: string[], checkpoint: JsonObject) {
    if (!this.#key) throw encryptionUnavailable();
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) throw invalid();
    let cleartext: Buffer;
    try {
      const json = JSON.stringify(checkpoint);
      if (!json.startsWith('{')) throw invalid();
      cleartext = Buffer.from(json);
    } catch { throw invalid(); }
    if (cleartext.length > maxCheckpointBytes) throw new AppError('task_checkpoint_too_large', '任务检查点超过 1 MiB。', 413);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(scope)));
    const encrypted = Buffer.concat([cipher.update(cleartext), cipher.final()]);
    return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), encrypted]);
  }

  decrypt(scope: string[], sealed: Buffer): JsonObject {
    if (!this.#key) throw encryptionUnavailable();
    try {
      if (sealed[0] !== version || sealed.length < headerLength || sealed.length > headerLength + maxCheckpointBytes) throw invalid();
      const cipher = createDecipheriv('aes-256-gcm', this.#key, sealed.subarray(1, 13));
      cipher.setAAD(Buffer.from(JSON.stringify(scope)));
      cipher.setAuthTag(sealed.subarray(13, headerLength));
      const result = JSON.parse(Buffer.concat([cipher.update(sealed.subarray(headerLength)), cipher.final()]).toString('utf8'));
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw invalid();
      return result;
    } catch { throw new AppError('task_checkpoint_unreadable', '任务检查点无法验证。', 409); }
  }
}
