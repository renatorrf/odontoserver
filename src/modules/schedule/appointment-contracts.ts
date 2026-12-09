import { query } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { conflict, notFound } from '../../utils/http-error';
import { contractTemplates } from './contract-templates';

export async function getAppointmentContracts(auth: AuthContext, eventId: string, run = query) {
  const { rows: [record] } = await run<{
    paciente_id: string; paciente: string; cpf: string | null; rg: string | null; endereco: string;
    clinica: string; cnpj: string | null; profissional: string | null; conselho: string;
    data_agenda: string; itens: Array<{ nome: string; extracao: boolean; emite: boolean; dentes: number[] }>;
  }>(`
    select p.id as paciente_id, p.nome as paciente, p.cpf, p.rg,
      concat_ws(', ', nullif(concat_ws(' ', ep.logradouro, ep.numero, ep.complemento),''), ep.bairro,
        nullif(concat_ws(' - ', ep.cidade, trim(ep.estado)),''), ep.cep) as endereco,
      coalesce(e.razao_social,e.nome_fantasia) as clinica, e.cnpj,
      pr.nome as profissional,
      case when pr.conselho_numero is not null then concat_ws(' ',pr.conselho_tipo,pr.conselho_uf,pr.conselho_numero) else '' end as conselho,
      to_char(a.inicio_em at time zone 'America/Sao_Paulo','DD/MM/YYYY HH24:MI') as data_agenda,
      coalesce(items.itens, '[]'::json) as itens
    from odonto.agenda_eventos a
    join odonto.empresas e on e.id=a.empresa_id
    join odonto.pacientes p on p.id=a.paciente_id and p.empresa_id=a.empresa_id
    left join odonto.paciente_enderecos ep on ep.paciente_id=p.id and ep.principal
    left join odonto.profissionais pr on pr.id=a.profissional_id and pr.empresa_id=a.empresa_id
    left join lateral (
      select json_agg(json_build_object('nome',i.descricao, 'extracao',i.extracao,
        'emite',coalesce(cp.emite_contrato,false), 'dentes',coalesce((
          select json_agg(d.numero_dente order by d.numero_dente) from odonto.procedimento_dentes d
           where d.agenda_item_id=i.id and d.empresa_id=i.empresa_id), '[]'::json)) order by i.descricao) as itens
        from odonto.agenda_evento_procedimentos i
        left join odonto.catalogo_procedimentos cp on cp.id=i.catalogo_procedimento_id and cp.empresa_id=i.empresa_id
       where i.agenda_evento_id=a.id and i.empresa_id=a.empresa_id and i.status<>'cancelado'
    ) items on true
    where a.empresa_id=$1 and a.id=$2 and a.tipo='consulta' and a.status not in ('cancelado','faltou')`,
    [auth.empresaId, eventId]);
  if (!record) throw notFound('Consulta com paciente nao encontrada.');
  if (!record.itens.some(item=>item.emite)) throw conflict('Ative Emite contrato no cadastro de um procedimento desta consulta.');

  const blank='____________________';
  const extracted = record.itens.filter(item=>item.extracao);
  const teeth = (items: typeof record.itens) => [...new Set(items.flatMap(item=>item.dentes))].sort((a,b)=>a-b).join(', ');
  const values: Record<string,string> = {
    paciente:record.paciente, cpf:record.cpf || blank, rg:record.rg || blank,
    endereco:record.endereco || blank, clinica:record.clinica, cnpj:record.cnpj || blank,
    profissional:record.profissional || blank, conselho:record.conselho || blank,
    comarca:blank, dentes:blank,
  };
  return {
    pacienteId:record.paciente_id,
    paciente:record.paciente, cpf:record.cpf, rg:record.rg, endereco:record.endereco,
    clinica:record.clinica, cnpj:record.cnpj, profissional:record.profissional, conselho:record.conselho,
    dataAgenda:record.data_agenda, dataDocumento:new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo'}).format(new Date()),
    procedimentos:record.itens.map(item=>item.nome),
    modelos:contractTemplates.filter(model=>model.id!=='extracao' || extracted.length>0).map(model=>{
      const dentes = model.id==='extracao' ? teeth(extracted) : null;
      const bloqueado = model.id==='extracao' && extracted.some(item=>!item.dentes.length);
      return { id:model.id,nome:model.nome,titulo:model.titulo,dentes,bloqueado,
        paragrafos:model.paragrafos.map(paragraph=>paragraph.replace(/\{\{(\w+)\}\}/g,
          (original,key:string) => key==='dentes' && dentes!==null ? dentes || blank : values[key] ?? original)),
      };
    }),
  };
}
