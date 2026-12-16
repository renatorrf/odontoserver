import { Request, Router } from 'express';
import { z } from 'zod';
import { forbidden } from '../../utils/http-error';
import { authenticate, requirePerfil } from '../../middlewares/auth';
import { asyncHandler } from '../../utils/async-handler';
import {
  bootstrapGestorSchema,
  changePasswordSchema,
  createGestorSchema,
  loginSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  patientLoginSchema,
} from './auth.schemas';
import {
  bootstrapGestor,
  changePassword,
  createGestor,
  login,
  loginPaciente,
  loginProfessional,
  requestPasswordReset,
  resetPassword,
  rememberedPatientDays,
  restorePatientSession,
  revokeRememberedPatient,
} from './auth.service';

const router = Router();
const patientCookieName = '__session';
const patientCookiePath = '/api/auth/paciente';

function patientCookie(req: Request): string | undefined {
  return req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => /^__session=[a-f0-9]{64}$/.test(value))?.slice(patientCookieName.length + 1);
}

function patientCookieOptions(req: Request) {
  return {
    httpOnly: true, sameSite: 'strict' as const, path: patientCookiePath,
    secure: !['localhost','127.0.0.1','[::1]'].includes(req.hostname) || req.get('X-Forwarded-Proto') === 'https',
  };
}

function assertPatientBrowserRequest(req: Request): void {
  if (req.get('X-Odonto-Portal') !== '1' || req.get('Sec-Fetch-Site') === 'cross-site') {
    throw forbidden('Abra o portal do paciente para gerenciar este dispositivo.');
  }
}

router.post('/profissional/login', asyncHandler(async (req, res) => {
  const result = await loginProfessional(loginSchema.parse(req.body));
  res.json({ success: true, ...result });
}));

router.post(
  '/bootstrap-gestor',
  asyncHandler(async (req, res) => {
    const payload = bootstrapGestorSchema.parse(req.body);
    const result = await bootstrapGestor(payload);

    res.status(201).json({
      success: true,
      ...result,
    });
  }),
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const payload = loginSchema.parse(req.body);
    const result = await login(payload);

    res.json({
      success: true,
      ...result,
    });
  }),
);

router.post(
  '/paciente/login',
  asyncHandler(async (req, res) => {
    const payload = patientLoginSchema.parse(req.body);
    if (payload.lembrarDispositivo || req.get('X-Odonto-Portal') === '1') assertPatientBrowserRequest(req);
    const result = await loginPaciente(payload);
    res.set('Cache-Control','no-store');
    if ('token' in result) {
      const { rememberToken, ...session } = result;
      if (req.get('X-Odonto-Portal') === '1') {
        const previous = patientCookie(req);
        if (previous) await revokeRememberedPatient(previous);
        if (rememberToken) res.cookie(patientCookieName, rememberToken, {
          ...patientCookieOptions(req), maxAge: rememberedPatientDays * 86400_000,
        });
        else if (previous) res.clearCookie(patientCookieName, patientCookieOptions(req));
      }
      res.json({ success:true, ...session });
      return;
    }
    res.json({
      success: true,
      ...result,
    });
  }),
);

router.post('/paciente/renovar', asyncHandler(async (req,res) => {
  assertPatientBrowserRequest(req);
  res.set('Cache-Control','no-store');
  const { clinica } = z.object({ clinica:z.string().max(60).regex(/^[a-z0-9-]+$/).optional() }).parse(req.body);
  const token = patientCookie(req);
  const session = token ? await restorePatientSession(token,clinica) : null;
  if (!session) { res.status(204).end(); return; }
  res.json({ success:true, ...session });
}));

router.post('/paciente/sair', asyncHandler(async (req,res) => {
  assertPatientBrowserRequest(req);
  const token = patientCookie(req);
  if (token) await revokeRememberedPatient(token);
  res.set('Cache-Control','no-store').clearCookie(patientCookieName,patientCookieOptions(req)).status(204).end();
}));

router.post(
  '/alterar-senha',
  authenticate,
  asyncHandler(async (req, res) => {
    const payload = changePasswordSchema.parse(req.body);
    await changePassword(req.auth!, payload);

    res.json({
      success: true,
      message: 'Senha alterada com sucesso.',
    });
  }),
);

router.post(
  '/senha/solicitar-reset',
  asyncHandler(async (req, res) => {
    const payload = passwordResetRequestSchema.parse(req.body);
    await requestPasswordReset(payload);

    res.json({
      success: true,
      message: 'Se houver um e-mail cadastrado, as instrucoes serao enviadas.',
    });
  }),
);

router.post(
  '/senha/resetar',
  asyncHandler(async (req, res) => {
    const payload = passwordResetConfirmSchema.parse(req.body);
    await resetPassword(payload);

    res.json({
      success: true,
      message: 'Senha redefinida com sucesso.',
    });
  }),
);

router.post(
  '/gestores',
  authenticate,
  requirePerfil(['portal_admin', 'gestor']),
  asyncHandler(async (req, res) => {
    const payload = createGestorSchema.parse(req.body);
    const result = await createGestor(req.auth!, payload);

    res.status(201).json({
      success: true,
      gestor: result,
    });
  }),
);

export default router;
