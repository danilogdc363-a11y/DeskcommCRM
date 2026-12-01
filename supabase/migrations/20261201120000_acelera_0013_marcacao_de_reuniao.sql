-- manifest: (Acelera) Marcação de reunião no negócio: etiquetas "Reunião agendada" e "Reunião realizada" entram sozinhas ao passar pelas etapas "Reunião marcada"/"Reunião feita" (ou à mão), com a data guardada em `source_metadata`; o histórico é marcado uma vez.
--
-- Pedido do Danilo (01/12/2026): saber exatamente quem já fez reunião, mesmo
-- que depois o negócio vá para no-show, negociação, nutrição, "já tinha
-- fechado antes" ou saia do funil. A posição da etapa não diz isso (a equipe
-- pula "Reunião feita" e vai direto para Negociação/Fechou), então a marcação
-- é uma ETIQUETA no card, que a equipe enxerga e pode pôr ou tirar à mão.
--
-- Regras:
--  * entrar em "Reunião marcada" põe "Reunião agendada";
--  * entrar em "Reunião feita" põe "Reunião realizada" E "Reunião agendada"
--    (reunião feita foi agendada);
--  * a data de cada marcação fica em `source_metadata.reuniao_agendada_em` /
--    `reuniao_realizada_em` — a primeira vez que a etiqueta apareceu. Pôr a
--    etiqueta à mão grava a data de agora; tirar a etiqueta apaga a data;
--  * sair da etapa NÃO tira a etiqueta: a reunião aconteceu.
--
-- Etapas achadas pelo NOME (sem acento e sem caixa), em qualquer funil da
-- organização: é como o painel Funil do comercial já as acha.
--
-- Gatilho BEFORE (mexe no próprio NEW, sem segundo UPDATE). Nunca derruba a
-- gravação do negócio: erro vira aviso. Idempotente; sem BEGIN/COMMIT.

create or replace function public.fn_acelera_nome_da_etapa(p_stage_id uuid)
returns text
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $fn$
  select lower(translate(btrim(s.name), 'ÁÀÂÃÉÊÍÓÔÕÚÇáàâãéêíóôõúç', 'AAAAEEIOOOUCaaaaeeiooouc'))
    from public.crm_stages s
   where s.id = p_stage_id
$fn$;

comment on function public.fn_acelera_nome_da_etapa(uuid) is
  'Acelera: nome da etapa sem acento e em minúsculas, para achar "Reunião marcada"/"Reunião feita" pelo nome.';

revoke execute on function public.fn_acelera_nome_da_etapa(uuid) from public, anon, authenticated;
grant execute on function public.fn_acelera_nome_da_etapa(uuid) to service_role;

create or replace function public.fn_acelera_marca_reuniao()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $fn$
declare
  v_etapa text;
  v_tags text[] := coalesce(new.tags, '{}');
  v_meta jsonb := coalesce(new.source_metadata, '{}'::jsonb);
begin
  -- 1. Entrou numa etapa de reunião: põe a etiqueta.
  if tg_op = 'INSERT' or new.stage_id is distinct from old.stage_id then
    v_etapa := public.fn_acelera_nome_da_etapa(new.stage_id);
    if v_etapa in ('reuniao marcada', 'reuniao feita') and not ('Reunião agendada' = any(v_tags)) then
      v_tags := array_append(v_tags, 'Reunião agendada');
    end if;
    if v_etapa = 'reuniao feita' and not ('Reunião realizada' = any(v_tags)) then
      v_tags := array_append(v_tags, 'Reunião realizada');
    end if;
  end if;

  -- 2. A data acompanha a etiqueta: aparece com ela, some sem ela.
  if 'Reunião agendada' = any(v_tags) then
    if v_meta->>'reuniao_agendada_em' is null then
      v_meta := v_meta || jsonb_build_object('reuniao_agendada_em', now());
    end if;
  else
    v_meta := v_meta - 'reuniao_agendada_em';
  end if;
  if 'Reunião realizada' = any(v_tags) then
    if v_meta->>'reuniao_realizada_em' is null then
      v_meta := v_meta || jsonb_build_object('reuniao_realizada_em', now());
    end if;
  else
    v_meta := v_meta - 'reuniao_realizada_em';
  end if;

  new.tags := v_tags;
  new.source_metadata := v_meta;
  return new;
exception when others then
  -- Mover ou salvar o negócio NUNCA falha por causa da marcação.
  raise warning 'fn_acelera_marca_reuniao: % (negocio %)', sqlerrm, new.id;
  return new;
end$fn$;

comment on function public.fn_acelera_marca_reuniao() is
  'Acelera: etiquetas "Reunião agendada"/"Reunião realizada" ao entrar em "Reunião marcada"/"Reunião feita", com a data em source_metadata (reuniao_agendada_em / reuniao_realizada_em).';

revoke execute on function public.fn_acelera_marca_reuniao() from public, anon, authenticated;
grant execute on function public.fn_acelera_marca_reuniao() to service_role;

drop trigger if exists trg_acelera_marca_reuniao on public.crm_leads;
create trigger trg_acelera_marca_reuniao
  before insert or update of stage_id, tags on public.crm_leads
  for each row
  execute function public.fn_acelera_marca_reuniao();

-- Histórico: quem já passou pelas etapas ganha a marcação, com a data da
-- PRIMEIRA entrada (ou a da etapa atual, se está nela sem mudança registrada).
with entradas as (
  select a.lead_id,
         public.fn_acelera_nome_da_etapa(coalesce(a.payload->>'to_stage_id', a.payload->>'para')::uuid) as etapa,
         a.performed_at
    from public.crm_lead_activities a
   where a.type = 'stage_changed'
     and coalesce(a.payload->>'to_stage_id', a.payload->>'para') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
), datas as (
  select l.id,
         least(
           (select min(e.performed_at) from entradas e where e.lead_id = l.id and e.etapa in ('reuniao marcada', 'reuniao feita')),
           case when public.fn_acelera_nome_da_etapa(l.stage_id) in ('reuniao marcada', 'reuniao feita')
                then coalesce(l.stage_changed_at, l.created_at) end
         ) as agendada_em,
         least(
           (select min(e.performed_at) from entradas e where e.lead_id = l.id and e.etapa = 'reuniao feita'),
           case when public.fn_acelera_nome_da_etapa(l.stage_id) = 'reuniao feita'
                then coalesce(l.stage_changed_at, l.created_at) end
         ) as realizada_em
    from public.crm_leads l
)
update public.crm_leads l
   set tags = (
         select array_agg(distinct t)
           from unnest(
             coalesce(l.tags, '{}')
             || case when d.agendada_em is not null then array['Reunião agendada'] else '{}'::text[] end
             || case when d.realizada_em is not null then array['Reunião realizada'] else '{}'::text[] end
           ) t
       ),
       source_metadata = coalesce(l.source_metadata, '{}'::jsonb)
         || case when d.agendada_em is not null and l.source_metadata->>'reuniao_agendada_em' is null
                 then jsonb_build_object('reuniao_agendada_em', d.agendada_em) else '{}'::jsonb end
         || case when d.realizada_em is not null and l.source_metadata->>'reuniao_realizada_em' is null
                 then jsonb_build_object('reuniao_realizada_em', d.realizada_em) else '{}'::jsonb end
  from datas d
 where d.id = l.id
   and (d.agendada_em is not null or d.realizada_em is not null);

notify pgrst, 'reload schema';
