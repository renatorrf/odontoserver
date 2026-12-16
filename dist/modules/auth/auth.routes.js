"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const zod_1 = require("zod");
const http_error_1 = require("../../utils/http-error");
const auth_1 = require("../../middlewares/auth");
const async_handler_1 = require("../../utils/async-handler");
const auth_schemas_1 = require("./auth.schemas");
const auth_service_1 = require("./auth.service");
const router = (0, express_1.Router)();
const patientCookieName = '__session';
const patientCookiePath = '/api/auth/paciente';
function patientCookie(req) {
    return req.headers.cookie?.split(';').map(value => value.trim())
        .find(value => /^__session=[a-f0-9]{64}$/.test(value))?.slice(patientCookieName.length + 1);
}
function patientCookieOptions(req) {
    return {
        httpOnly: true, sameSite: 'strict', path: patientCookiePath,
        secure: !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname) || req.get('X-Forwarded-Proto') === 'https',
    };
}
function assertPatientBrowserRequest(req) {
    if (req.get('X-Odonto-Portal') !== '1' || req.get('Sec-Fetch-Site') === 'cross-site') {
        throw (0, http_error_1.forbidden)('Abra o portal do paciente para gerenciar este dispositivo.');
    }
}
router.post('/profissional/login', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const result = await (0, auth_service_1.loginProfessional)(auth_schemas_1.loginSchema.parse(req.body));
    res.json({ success: true, ...result });
}));
router.post('/bootstrap-gestor', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.bootstrapGestorSchema.parse(req.body);
    const result = await (0, auth_service_1.bootstrapGestor)(payload);
    res.status(201).json({
        success: true,
        ...result,
    });
}));
router.post('/login', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.loginSchema.parse(req.body);
    const result = await (0, auth_service_1.login)(payload);
    res.json({
        success: true,
        ...result,
    });
}));
router.post('/paciente/login', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.patientLoginSchema.parse(req.body);
    if (payload.lembrarDispositivo || req.get('X-Odonto-Portal') === '1')
        assertPatientBrowserRequest(req);
    const result = await (0, auth_service_1.loginPaciente)(payload);
    res.set('Cache-Control', 'no-store');
    if ('token' in result) {
        const { rememberToken, ...session } = result;
        if (req.get('X-Odonto-Portal') === '1') {
            const previous = patientCookie(req);
            if (previous)
                await (0, auth_service_1.revokeRememberedPatient)(previous);
            if (rememberToken)
                res.cookie(patientCookieName, rememberToken, {
                    ...patientCookieOptions(req), maxAge: auth_service_1.rememberedPatientDays * 86400_000,
                });
            else if (previous)
                res.clearCookie(patientCookieName, patientCookieOptions(req));
        }
        res.json({ success: true, ...session });
        return;
    }
    res.json({
        success: true,
        ...result,
    });
}));
router.post('/paciente/renovar', (0, async_handler_1.asyncHandler)(async (req, res) => {
    assertPatientBrowserRequest(req);
    res.set('Cache-Control', 'no-store');
    const { clinica } = zod_1.z.object({ clinica: zod_1.z.string().max(60).regex(/^[a-z0-9-]+$/).optional() }).parse(req.body);
    const token = patientCookie(req);
    const session = token ? await (0, auth_service_1.restorePatientSession)(token, clinica) : null;
    if (!session) {
        res.status(204).end();
        return;
    }
    res.json({ success: true, ...session });
}));
router.post('/paciente/sair', (0, async_handler_1.asyncHandler)(async (req, res) => {
    assertPatientBrowserRequest(req);
    const token = patientCookie(req);
    if (token)
        await (0, auth_service_1.revokeRememberedPatient)(token);
    res.set('Cache-Control', 'no-store').clearCookie(patientCookieName, patientCookieOptions(req)).status(204).end();
}));
router.post('/alterar-senha', auth_1.authenticate, (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.changePasswordSchema.parse(req.body);
    await (0, auth_service_1.changePassword)(req.auth, payload);
    res.json({
        success: true,
        message: 'Senha alterada com sucesso.',
    });
}));
router.post('/senha/solicitar-reset', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.passwordResetRequestSchema.parse(req.body);
    await (0, auth_service_1.requestPasswordReset)(payload);
    res.json({
        success: true,
        message: 'Se houver um e-mail cadastrado, as instrucoes serao enviadas.',
    });
}));
router.post('/senha/resetar', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.passwordResetConfirmSchema.parse(req.body);
    await (0, auth_service_1.resetPassword)(payload);
    res.json({
        success: true,
        message: 'Senha redefinida com sucesso.',
    });
}));
router.post('/gestores', auth_1.authenticate, (0, auth_1.requirePerfil)(['portal_admin', 'gestor']), (0, async_handler_1.asyncHandler)(async (req, res) => {
    const payload = auth_schemas_1.createGestorSchema.parse(req.body);
    const result = await (0, auth_service_1.createGestor)(req.auth, payload);
    res.status(201).json({
        success: true,
        gestor: result,
    });
}));
exports.default = router;
