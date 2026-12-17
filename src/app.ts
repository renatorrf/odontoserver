import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { ZodError } from 'zod';
import { env } from './config/env';
import { authenticate, requirePerfil } from './middlewares/auth';
import authRoutes from './modules/auth/auth.routes';
import clientRoutes from './modules/client/client.routes';
import commercialRoutes from './modules/commercial/commercial.routes';
import financeRoutes from './modules/finance/finance.routes';
import patientRoutes from './modules/patients/patient.routes';
import professionalRoutes from './modules/professionals/professional.routes';
import procedureRoutes from './modules/procedures/procedure.routes';
import projectionRoutes from './modules/projection/projection.routes';
import scheduleRoutes from './modules/schedule/schedule.routes';
import settingsRoutes from './modules/settings/settings.routes';
import accessRoutes from './modules/access/access.routes';
import professionalPortalRoutes from './modules/professional-portal/portal.routes';
import pushRoutes from './modules/portal-push/push.routes';
import { requirePermission, requireWritePermission } from './middlewares/permissions';
import { HttpError } from './utils/http-error';
import { platformRoutes, brandingRoutes } from './modules/platform/platform.routes';
import { clinicBilling } from './modules/platform/billing.routes';
import { mercadoPagoWebhook } from './modules/platform/mercado-pago';
import { whatsappWebhook, whatsappInbox } from './modules/settings/whatsapp-webhook.routes';
import { patientContractSignatures, publicContractSignatures } from './modules/schedule/contract-signatures';
import { clinicContactRoutes } from './modules/settings/clinic-contact.routes';
import { pendingAttendanceJobRoutes } from './modules/schedule/pending-attendance-job.routes';

export const app = express();

app.use(
  cors({
    origin: env.corsOrigin,
  }),
);

app.use('/api/webhooks/whatsapp', whatsappWebhook);
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({
    success: true,
    service: 'odonto-backend',
    timestamp: new Date().toISOString(),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/jobs', pendingAttendanceJobRoutes);
app.use('/api/plataforma', platformRoutes);
app.use('/api/assinatura', clinicBilling);
app.use('/api/webhooks/mercado-pago/teste', mercadoPagoWebhook);
app.use('/api/marca', brandingRoutes);
app.use('/contato/clinica', clinicContactRoutes);
app.use('/api/whatsapp', authenticate, whatsappInbox);
app.use('/api/assinatura-contrato', publicContractSignatures);
app.use('/api/pacientes/:patientId/contratos-assinados', authenticate, requirePermission('menu.pacientes'), patientContractSignatures);
app.use(
  '/api/pacientes',
  authenticate,
  requirePermission('menu.pacientes'),
  patientRoutes,
);
app.use(
  '/api/profissionais',
  authenticate,
  requirePermission('menu.profissionais'),
  requireWritePermission('profissionais.editar'),
  professionalRoutes,
);
app.use(
  '/api/agenda',
  authenticate,
  requirePermission('menu.agenda'),
  requireWritePermission('agenda.editar'),
  scheduleRoutes,
);
app.use(
  '/api/procedimentos',
  authenticate,
  requirePermission('menu.procedimentos'),
  procedureRoutes,
);
app.use(
  '/api/financeiro',
  authenticate,
  financeRoutes,
);
app.use(
  '/api/projecao',
  authenticate,
  requirePermission('menu.projecao'),
  requireWritePermission('projecao.notificar'),
  projectionRoutes,
);
app.use(
  '/api/comercial',
  authenticate,
  requirePermission('menu.comercial'),
  requireWritePermission('comercial.editar'),
  commercialRoutes,
);
app.use(
  '/api/configuracoes',
  authenticate,
  requirePermission('menu.configuracoes'),
  requireWritePermission('configuracoes.integracoes.editar'),
  settingsRoutes,
);
app.use('/api/acessos', authenticate, accessRoutes);
app.use('/api/cliente', authenticate, requirePerfil(['paciente']), clientRoutes);
app.use('/api/portal-profissional', authenticate, requirePerfil(['dentista']), professionalPortalRoutes);
app.use('/api/portal-push', authenticate, requirePerfil(['paciente','dentista']), pushRoutes);

app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: 'Rota nao encontrada.',
  });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof multer.MulterError) {
    res.status(400).json({
      success: false,
      message: error.code === 'LIMIT_FILE_SIZE' ? 'O arquivo deve ter no maximo 10 MB.' : 'Falha ao receber o arquivo.',
    });
    return;
  }

  if (error instanceof ZodError) {
    const firstIssue = error.issues[0];
    res.status(400).json({
      success: false,
      message: firstIssue?.message || 'Dados invalidos.',
      details: { ...error.flatten(), fields: error.issues.map(({ path, message }) => ({ path: path.join('.'), message })) },
    });
    return;
  }

  if (error instanceof HttpError) {
    res.status(error.statusCode).json({
      success: false,
      message: error.message,
      details: error.details,
    });
    return;
  }

  console.error(error);
  res.status(500).json({
    success: false,
    message: 'Erro interno do servidor.',
  });
});
