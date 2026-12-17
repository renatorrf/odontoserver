"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.app = void 0;
const cors_1 = __importDefault(require("cors"));
const express_1 = __importDefault(require("express"));
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const env_1 = require("./config/env");
const auth_1 = require("./middlewares/auth");
const auth_routes_1 = __importDefault(require("./modules/auth/auth.routes"));
const client_routes_1 = __importDefault(require("./modules/client/client.routes"));
const commercial_routes_1 = __importDefault(require("./modules/commercial/commercial.routes"));
const finance_routes_1 = __importDefault(require("./modules/finance/finance.routes"));
const patient_routes_1 = __importDefault(require("./modules/patients/patient.routes"));
const professional_routes_1 = __importDefault(require("./modules/professionals/professional.routes"));
const procedure_routes_1 = __importDefault(require("./modules/procedures/procedure.routes"));
const projection_routes_1 = __importDefault(require("./modules/projection/projection.routes"));
const schedule_routes_1 = __importDefault(require("./modules/schedule/schedule.routes"));
const settings_routes_1 = __importDefault(require("./modules/settings/settings.routes"));
const access_routes_1 = __importDefault(require("./modules/access/access.routes"));
const portal_routes_1 = __importDefault(require("./modules/professional-portal/portal.routes"));
const push_routes_1 = __importDefault(require("./modules/portal-push/push.routes"));
const permissions_1 = require("./middlewares/permissions");
const http_error_1 = require("./utils/http-error");
const platform_routes_1 = require("./modules/platform/platform.routes");
const billing_routes_1 = require("./modules/platform/billing.routes");
const mercado_pago_1 = require("./modules/platform/mercado-pago");
const whatsapp_webhook_routes_1 = require("./modules/settings/whatsapp-webhook.routes");
const contract_signatures_1 = require("./modules/schedule/contract-signatures");
const clinic_contact_routes_1 = require("./modules/settings/clinic-contact.routes");
const pending_attendance_job_routes_1 = require("./modules/schedule/pending-attendance-job.routes");
exports.app = (0, express_1.default)();
exports.app.use((0, cors_1.default)({
    origin: env_1.env.corsOrigin,
}));
exports.app.use('/api/webhooks/whatsapp', whatsapp_webhook_routes_1.whatsappWebhook);
exports.app.use(express_1.default.json({ limit: '1mb' }));
exports.app.get('/health', (_req, res) => {
    res.json({
        success: true,
        service: 'odonto-backend',
        timestamp: new Date().toISOString(),
    });
});
exports.app.use('/api/auth', auth_routes_1.default);
exports.app.use('/api/jobs', pending_attendance_job_routes_1.pendingAttendanceJobRoutes);
exports.app.use('/api/plataforma', platform_routes_1.platformRoutes);
exports.app.use('/api/assinatura', billing_routes_1.clinicBilling);
exports.app.use('/api/webhooks/mercado-pago/teste', mercado_pago_1.mercadoPagoWebhook);
exports.app.use('/api/marca', platform_routes_1.brandingRoutes);
exports.app.use('/contato/clinica', clinic_contact_routes_1.clinicContactRoutes);
exports.app.use('/api/whatsapp', auth_1.authenticate, whatsapp_webhook_routes_1.whatsappInbox);
exports.app.use('/api/assinatura-contrato', contract_signatures_1.publicContractSignatures);
exports.app.use('/api/pacientes/:patientId/contratos-assinados', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.pacientes'), contract_signatures_1.patientContractSignatures);
exports.app.use('/api/pacientes', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.pacientes'), patient_routes_1.default);
exports.app.use('/api/profissionais', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.profissionais'), (0, permissions_1.requireWritePermission)('profissionais.editar'), professional_routes_1.default);
exports.app.use('/api/agenda', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.agenda'), (0, permissions_1.requireWritePermission)('agenda.editar'), schedule_routes_1.default);
exports.app.use('/api/procedimentos', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.procedimentos'), procedure_routes_1.default);
exports.app.use('/api/financeiro', auth_1.authenticate, finance_routes_1.default);
exports.app.use('/api/projecao', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.projecao'), (0, permissions_1.requireWritePermission)('projecao.notificar'), projection_routes_1.default);
exports.app.use('/api/comercial', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.comercial'), (0, permissions_1.requireWritePermission)('comercial.editar'), commercial_routes_1.default);
exports.app.use('/api/configuracoes', auth_1.authenticate, (0, permissions_1.requirePermission)('menu.configuracoes'), (0, permissions_1.requireWritePermission)('configuracoes.integracoes.editar'), settings_routes_1.default);
exports.app.use('/api/acessos', auth_1.authenticate, access_routes_1.default);
exports.app.use('/api/cliente', auth_1.authenticate, (0, auth_1.requirePerfil)(['paciente']), client_routes_1.default);
exports.app.use('/api/portal-profissional', auth_1.authenticate, (0, auth_1.requirePerfil)(['dentista']), portal_routes_1.default);
exports.app.use('/api/portal-push', auth_1.authenticate, (0, auth_1.requirePerfil)(['paciente', 'dentista']), push_routes_1.default);
exports.app.use((_req, res) => {
    res.status(404).json({
        success: false,
        message: 'Rota nao encontrada.',
    });
});
exports.app.use((error, _req, res, _next) => {
    if (error instanceof multer_1.default.MulterError) {
        res.status(400).json({
            success: false,
            message: error.code === 'LIMIT_FILE_SIZE' ? 'O arquivo deve ter no maximo 10 MB.' : 'Falha ao receber o arquivo.',
        });
        return;
    }
    if (error instanceof zod_1.ZodError) {
        const firstIssue = error.issues[0];
        res.status(400).json({
            success: false,
            message: firstIssue?.message || 'Dados invalidos.',
            details: { ...error.flatten(), fields: error.issues.map(({ path, message }) => ({ path: path.join('.'), message })) },
        });
        return;
    }
    if (error instanceof http_error_1.HttpError) {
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
