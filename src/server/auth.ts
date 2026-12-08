import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppMode, SessionDTO, UserRole } from '../shared/contracts.ts';
import { getRuntimeConfig } from './config.ts';

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

function getSigningSecret(): string {
  return process.env.NOC_AUTH_SECRET?.trim() || EPHEMERAL_SECRET;
}

export interface TokenPayload {
  userId: string;
  nome: string;
  email: string;
  role: UserRole;
  canalTeams: string;
  mode: AppMode;
  exp: number;
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const [salt, expectedHex] = storedHash.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function issueSessionToken(params: {
  userId: string;
  nome: string;
  email: string;
  role: UserRole;
  canalTeams: string;
  mode: AppMode;
}): SessionDTO {
  const payload: TokenPayload = {
    ...params,
    exp: Date.now() + 12 * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');

  return {
    token: `${encoded}.${sig}`,
    nome: params.nome,
    email: params.email,
    role: params.role,
    canalTeams: params.canalTeams,
    mode: params.mode,
  };
}

export function verifySessionToken(
  token: string | undefined,
  expectedMode: AppMode,
): TokenPayload | null {
  if (!token || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    if (parsed.mode !== expectedMode) return null;
    if (parsed.role !== 'analista' && parsed.role !== 'coordenador') return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface AuthenticatedRequest extends Request {
  sessionUser?: TokenPayload;
}

export function requireAuth(
  allowedRoles: UserRole[],
  expectedModeOverride?: AppMode | (() => AppMode),
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const expectedMode =
      typeof expectedModeOverride === 'function'
        ? expectedModeOverride()
        : expectedModeOverride || getRuntimeConfig().mode;
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const session = verifySessionToken(bearer, expectedMode);

    if (!session) {
      res.status(401).json({
        error: 'Autenticação necessária. Sessão ausente, expirada ou incompatível com o modo ativo.',
      });
      return;
    }

    if (!allowedRoles.includes(session.role)) {
      res.status(403).json({
        error: `Perfil "${session.role}" não possui permissão para esta operação.`,
      });
      return;
    }

    req.sessionUser = session;
    next();
  };
}

export function verifyWebhookSecret(
  providedSecret: string | undefined,
  expectedSecret: string | null,
): { ok: boolean; reason?: string } {
  if (!expectedSecret) {
    return {
      ok: false,
      reason: 'Segredo de webhook não configurado no backend.',
    };
  }
  if (!providedSecret) {
    return { ok: false, reason: 'Cabeçalho de autenticação do webhook ausente.' };
  }
  const a = Buffer.from(providedSecret);
  const b = Buffer.from(expectedSecret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Segredo de webhook inválido.' };
  }
  return { ok: true };
}

export function sanitizeForLog(input: string, maxLen = 220): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(token|password|secret|api_key|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
