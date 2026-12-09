import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { env } from '../../config/env';
import { query, transaction } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { asyncHandler } from '../../utils/async-handler';
import { badRequest, conflict, notFound } from '../../utils/http-error';
import { getAppointmentContracts } from './appointment-contracts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const pinDigest = (token: string, pin: string) =>
  createHmac('sha256', env.jwtSecret).update(`contract-pin:${token}:${pin}`).digest('hex');
const dateTime = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo',
});
const credentialsSchema = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/), pin: z.string().regex(/^\d{6}$/) });
const pointSchema = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const strokesSchema = z.array(z.array(pointSchema).min(2).max(1500)).min(1).max(50)
  .refine(strokes => strokes.reduce((count, stroke) => count + stroke.length, 0) <= 5000 &&
    strokes.some(stroke => stroke.some(([x,y]) => Math.hypot(x-stroke[0][0], y-stroke[0][1]) >= .02)),
    'Desenhe a assinatura antes de enviar.');
const signSchema = credentialsSchema.extend({ aceito: z.literal(true), assinatura: strokesSchema });
type Strokes = z.infer<typeof strokesSchema>;
type Contract = Awaited<ReturnType<typeof getAppointmentContracts>>;
type Snapshot = Omit<Contract, 'modelos' | 'pacienteId'> & { modelo: Contract['modelos'][number]; aceite: string };
type StoredSnapshot = Snapshot | { utf8Base64: string };

// Keep the exact contract text even on databases that cannot store its Unicode characters.
const encodeSnapshot = (doc: Snapshot): StoredSnapshot => ({
  utf8Base64: Buffer.from(JSON.stringify(doc), 'utf8').toString('base64'),
});
const decodeSnapshot = (doc: StoredSnapshot): Snapshot => 'utf8Base64' in doc
  ? JSON.parse(Buffer.from(doc.utf8Base64, 'base64').toString('utf8')) as Snapshot
  : doc;

function contractDetails(documento: Snapshot): [string, string][] {
  const { clinica, cnpj, paciente, cpf, rg, endereco, profissional, conselho, procedimentos, dataAgenda, dataDocumento, modelo } = documento;
  return [
    ['Clínica', clinica], ['CNPJ', cnpj || 'Não informado'], ['Paciente', paciente], ['CPF', cpf || 'Não informado'],
    ['RG', rg || 'Não informado'], ['Endereço', endereco || 'Não informado'],
    ['Profissional', profissional || 'Não informado'], ['Registro profissional', conselho || 'Não informado'],
    ['Agendamento', dataAgenda], ['Documento', dataDocumento], ['Procedimentos', procedimentos.join(', ')],
    ...(modelo.dentes ? [['Dentes planejados (FDI)', modelo.dentes] as [string,string]] : []),
  ];
}

export async function issueContractSignature(auth: AuthContext, eventId: string, modelId: string) {
  return transaction(async client => {
    await client.query('select id from odonto.agenda_eventos where empresa_id=$1 and id=$2 for update', [auth.empresaId,eventId]);
    const { modelos, pacienteId, ...fields } = await getAppointmentContracts(auth,eventId,client.query.bind(client));
    const modelo = modelos.find(item => item.id === modelId);
    if (!modelo) throw notFound('Modelo de contrato não disponível neste agendamento.');
    const { rowCount } = await client.query(`select 1 from odonto.assinaturas_contratos
      where empresa_id=$1 and agendamento_id=$2 and modelo_id=$3 and assinado_em is not null limit 1`,
      [auth.empresaId,eventId,modelId]);
    if (rowCount) throw conflict('Este modelo já foi assinado neste agendamento. Consulte os contratos assinados.');
    if (modelo.bloqueado) throw conflict('Informe os dentes no agendamento antes de gerar o contrato.');
    const documento: Snapshot = { ...fields, modelo, aceite: 'Li o documento apresentado e concordo em assiná-lo eletronicamente.' };
    const token = randomBytes(32).toString('hex');
    const pin = String(randomInt(1_000_000)).padStart(6, '0');
    await client.query(`update odonto.assinaturas_contratos set revogado_em=now(), pin_hash=null
      where empresa_id=$1 and agendamento_id=$2 and modelo_id=$3 and assinado_em is null
        and revogado_em is null and expira_em>now()`, [auth.empresaId,eventId,modelId]);
    const { rows: [record] } = await client.query<{ id: string; expiraEm: Date }>(`
      insert into odonto.assinaturas_contratos
        (empresa_id,paciente_id,agendamento_id,modelo_id,documento,token_hash,pin_hash,expira_em,criado_por)
      values ($1,$2,$3,$4,$5,$6,$7,now()+interval '15 minutes',$8)
      returning id, expira_em as "expiraEm"`,
      [auth.empresaId,pacienteId,eventId,modelId,encodeSnapshot(documento),sha(token),pinDigest(token,pin),auth.usuarioId]);
    return { token, pin, ...record };
  });
}

async function makePdf(documento: Snapshot, id: string, instant: Date, assinatura: Strokes): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({ size:'A4', margin:48, info:{ Title:documento.modelo.titulo } });
    const chunks: Buffer[] = [];
    pdf.on('data', chunk => chunks.push(chunk));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
    pdf.font('Helvetica-Bold').fontSize(16).text(documento.modelo.titulo);
    pdf.moveDown(.7).font('Helvetica').fontSize(10);
    for (const [label, value] of contractDetails(documento)) pdf.text(`${label}: ${value}`);
    pdf.moveDown();
    for (const paragrafo of documento.modelo.paragrafos) pdf.text(paragrafo, { paragraphGap:8, lineGap:2 });
    pdf.moveDown();
    if (pdf.y + 190 > pdf.page.height - 48) pdf.addPage();
    pdf.font('Helvetica-Bold').text('Assinatura eletrônica do paciente');
    pdf.font('Helvetica').moveDown(.4).text(documento.aceite);
    const x = 48, y = pdf.y + 9, width = 330, height = 110;
    pdf.save().rect(x,y,width,height).stroke('#bdc9c6').lineWidth(1.6).lineCap('round').lineJoin('round');
    for (const stroke of assinatura) {
      stroke.forEach(([px,py],i) => i === 0 ? pdf.moveTo(x+px*width,y+py*height) : pdf.lineTo(x+px*width,y+py*height));
      pdf.stroke('#163d37');
    }
    pdf.restore();
    pdf.text(documento.paciente,x,y+height+8);
    pdf.text(`Assinado em ${dateTime.format(instant)} (Brasília) | Registro ${id}`);
    pdf.end();
  });
}

export async function accessContractSignature(input: z.infer<typeof credentialsSchema>, assinatura?: Strokes) {
  const result = await transaction(async client => {
    const tokenHash = sha(input.token);
    // Acquire locks in the same order as issuance: appointment, then signature request.
    if (assinatura) await client.query(`select a.id from odonto.agenda_eventos a
      join odonto.assinaturas_contratos s on s.agendamento_id=a.id and s.empresa_id=a.empresa_id
      where s.token_hash=$1 for update of a`, [tokenHash]);
    const { rows: [record] } = await client.query<{
      id: string; documento: StoredSnapshot; pin_hash: string | null; disponivel: boolean; tentativas: number;
      assinado_em: Date | null;
    }>(`select id,documento,pin_hash,tentativas,assinado_em,
        expira_em>clock_timestamp() and revogado_em is null and not exists (
          select 1 from odonto.assinaturas_contratos signed where signed.empresa_id=s.empresa_id
            and signed.agendamento_id=s.agendamento_id and signed.modelo_id=s.modelo_id
            and signed.assinado_em is not null
        ) and exists (
          select 1 from odonto.agenda_eventos a where a.id=s.agendamento_id and a.empresa_id=s.empresa_id
            and a.paciente_id=s.paciente_id and a.status not in ('cancelado','faltou')
        ) as disponivel
      from odonto.assinaturas_contratos s where token_hash=$1 for update`, [tokenHash]);
    if (!record?.disponivel || record.assinado_em || !record.pin_hash || record.tentativas >= 5) {
      return { erro:'Link indisponível. Solicite um novo QR code à clínica.' };
    }
    if (!timingSafeEqual(Buffer.from(record.pin_hash,'hex'), Buffer.from(pinDigest(input.token,input.pin),'hex'))) {
      await client.query('update odonto.assinaturas_contratos set tentativas=tentativas+1 where id=$1',[record.id]);
      return { erro:'PIN incorreto. Confira o código com a clínica.' };
    }
    const documento = decodeSnapshot(record.documento);
    if (!assinatura) {
      const { modelo, aceite } = documento;
      return { modelo, aceite, campos:contractDetails(documento) };
    }
    const instant = new Date();
    const pdf = await makePdf(documento,record.id,instant,assinatura);
    await client.query(`update odonto.assinaturas_contratos set assinado_em=$2,pdf=$3,pdf_sha256=$4,pin_hash=null
      where id=$1`, [record.id,instant,pdf,sha(pdf)]);
    return { assinadoEm:instant };
  });
  if (result.erro) throw badRequest(result.erro);
  return result;
}

export const publicContractSignatures = Router();
publicContractSignatures.use((_req,res,next) => { res.set('Cache-Control','no-store'); next(); });
publicContractSignatures.post('/visualizar', asyncHandler(async (req,res) => {
  res.json(await accessContractSignature(credentialsSchema.parse(req.body)));
}));
publicContractSignatures.post('/assinar', asyncHandler(async (req,res) => {
  const input = signSchema.parse(req.body);
  res.json(await accessContractSignature(input,input.assinatura));
}));

export const patientContractSignatures = Router({ mergeParams:true });
patientContractSignatures.use((_req,res,next) => { res.set('Cache-Control','no-store'); next(); });
const patientParams = z.object({ patientId:z.string().uuid() });
const contractFilter = z.object({ agendamentoId:z.string().uuid().optional() });
patientContractSignatures.get('/', asyncHandler(async (req,res) => {
  const { patientId } = patientParams.parse(req.params);
  const { agendamentoId } = contractFilter.parse(req.query);
  const { rows } = await query<{ id:string; documento:StoredSnapshot; assinadoEm:Date }>(`select id,documento,assinado_em as "assinadoEm"
    from odonto.assinaturas_contratos where empresa_id=$1 and paciente_id=$2 and assinado_em is not null
    and ($3::uuid is null or agendamento_id=$3::uuid)
    order by assinado_em desc`, [req.auth!.empresaId,patientId,agendamentoId ?? null]);
  res.json(rows.map(({ id, documento, assinadoEm }) => ({ id, titulo:decodeSnapshot(documento).modelo.titulo, assinadoEm })));
}));
patientContractSignatures.get('/:documentId/pdf', asyncHandler(async (req,res) => {
  const { patientId,documentId } = patientParams.extend({ documentId:z.string().uuid() }).parse(req.params);
  const { agendamentoId } = contractFilter.parse(req.query);
  const { rows:[row] } = await query<{pdf:Buffer;pdf_sha256:string}>(`select pdf,pdf_sha256
    from odonto.assinaturas_contratos where empresa_id=$1 and paciente_id=$2 and id=$3 and assinado_em is not null
      and ($4::uuid is null or agendamento_id=$4::uuid)`,
    [req.auth!.empresaId,patientId,documentId,agendamentoId ?? null]);
  if (!row) throw notFound('Contrato assinado não encontrado.');
  if (sha(row.pdf) !== row.pdf_sha256) throw conflict('Não foi possível verificar a integridade do PDF.');
  res.type('application/pdf').attachment(`contrato-${documentId}.pdf`).send(row.pdf);
}));
