import { HttpException } from '@nestjs/common';
import { randomBytes } from 'crypto';

/** Provider-style error body: `{ error: { code, message, requestId } }`. */
export class SandboxError extends HttpException {
  constructor(status: number, code: string, message: string) {
    super({ error: { code, message, requestId: `req_${randomBytes(8).toString('hex')}` } }, status);
  }
}
