/**
 * Acelera (fork): Análise › Funil de vendas.
 *
 * Funções PURAS — a rota busca no banco e no Meta, aqui só se conta.
 *
 * Quatro degraus no funil padrão da organização:
 *   1. Leads novos   — `crm_leads.created_at` no período.
 *   2. Responderam   — o contato do lead mandou ao menos uma mensagem (inbound).
 *   3. Reunião       — passou pela etapa "Reunião marcada" (está nela, ou há
 *                      `stage_changed` para ela).
 *   4. Fecharam      — etapa ganha (`is_won`).
 *
 * Dois jeitos de olhar o mesmo período (`modo`):
 *   - "coorte": só os leads CRIADOS no período, e onde estão hoje. Responde
 *     "dos leads que chegaram em novembro, quantos viraram venda?".
 *   - "movimento": quem ENTROU em cada degrau dentro do período, não importa
 *     quando foi criado. Responde "quantas reuniões marcamos em novembro?".
 *     Aqui "respondeu" = a PRIMEIRA mensagem do contato caiu no período, e
 *     reunião/fechou = houve mudança para a etapa no período.
 *
 * Os dias são cortados em Brasília.
 */

export const FUSO = "America/Sao_Paulo";
export const DIAS_MAXIMOS = 120;

export type Preset = "este_mes" | "mes_passado" | "7d" | "14d" | "28d";
export type Modo = "coorte" | "movimento";

export interface Janela {
  /** Início inclusivo (UTC). */
  de: Date;
  /** Fim exclusivo (UTC). */
  ate: Date;
  /** Primeiro e último dia (AAAA-MM-DD, Brasília), inclusivos. */
  primeiroDia: string;
  ultimoDia: string;
}

// ─── Datas ──────────────────────────────────────────────────────────────────

export function diaNoFuso(instante: Date, fuso = FUSO): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: fuso,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instante);
}

function partes(dia: string): [number, number, number] {
  const [a = 0, m = 1, d = 1] = dia.split("-").map(Number);
  return [a, m, d];
}

function deslocamentoMin(instante: Date, fuso: string): number {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: fuso,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instante);
  const v = (t: string) => Number(p.find((x) => x.type === t)?.value);
  const comoUtc = Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"), v("second"));
  return Math.round((comoUtc - instante.getTime()) / 60_000);
}

/** Meia-noite do dia no fuso, como instante UTC. */
export function inicioDoDia(dia: string, fuso = FUSO): Date {
  const [a, m, d] = partes(dia);
  const palpite = new Date(Date.UTC(a, m - 1, d));
  const off = deslocamentoMin(palpite, fuso);
  const corrigido = new Date(palpite.getTime() - off * 60_000);
  const off2 = deslocamentoMin(corrigido, fuso);
  return off2 === off ? corrigido : new Date(palpite.getTime() - off2 * 60_000);
}

export function somarDias(dia: string, n: number): string {
  const [a, m, d] = partes(dia);
  return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
}

export function contarDias(de: string, ate: string): number {
  const [a1, m1, d1] = partes(de);
  const [a2, m2, d2] = partes(ate);
  return Math.round((Date.UTC(a2, m2 - 1, d2) - Date.UTC(a1, m1 - 1, d1)) / 86_400_000) + 1;
}

function janelaDeDias(primeiroDia: string, ultimoDia: string): Janela {
  return {
    de: inicioDoDia(primeiroDia),
    ate: inicioDoDia(somarDias(ultimoDia, 1)),
    primeiroDia,
    ultimoDia,
  };
}

/** "Últimos N dias" inclui hoje; "este mês" vai do dia 1 até hoje. */
export function janelaDoPreset(preset: Preset, agora: Date): Janela {
  const hoje = diaNoFuso(agora);
  const [a, m] = partes(hoje);
  switch (preset) {
    case "este_mes":
      return janelaDeDias(`${hoje.slice(0, 8)}01`, hoje);
    case "mes_passado": {
      const primeiro = new Date(Date.UTC(a, m - 2, 1)).toISOString().slice(0, 10);
      const ultimo = new Date(Date.UTC(a, m - 1, 0)).toISOString().slice(0, 10);
      return janelaDeDias(primeiro, ultimo);
    }
    default: {
      const n = Number(preset.replace("d", ""));
      return janelaDeDias(somarDias(hoje, -(n - 1)), hoje);
    }
  }
}

/** Intervalo livre; `null` se inválido ou maior que o teto. */
export function janelaLivre(de: string, ate: string): Janela | null {
  const formato = /^\d{4}-\d{2}-\d{2}$/;
  if (!formato.test(de) || !formato.test(ate) || de > ate) return null;
  if (contarDias(de, ate) > DIAS_MAXIMOS) return null;
  return janelaDeDias(de, ate);
}

/** O período de mesmo tamanho imediatamente antes. */
export function janelaAnterior(j: Janela): Janela {
  const n = contarDias(j.primeiroDia, j.ultimoDia);
  const ultimo = somarDias(j.primeiroDia, -1);
  return janelaDeDias(somarDias(ultimo, -(n - 1)), ultimo);
}

// ─── Origem ─────────────────────────────────────────────────────────────────

const UTM_DO_META = new Set(["ig", "facebook", "fb", "instagram", "meta"]);

/**
 * Lead que veio do Meta: anúncio de clique para WhatsApp (`meta_ads`) ou
 * formulário que chegou por webhook com utm/source_name do Instagram/Facebook.
 */
export function ehDoMeta(source: string | null, metadata: Record<string, unknown> | null): boolean {
  if (source === "meta_ads") return true;
  const texto = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const utm = texto(metadata?.utm_source);
  const nome = texto(metadata?.source_name);
  return UTM_DO_META.has(utm) || UTM_DO_META.has(nome);
}

// ─── Funil ──────────────────────────────────────────────────────────────────

export interface LeadDoFunil {
  id: string;
  contatoId: string | null;
  criadoEm: string;
  etapaId: string;
  doMeta: boolean;
  /**
   * Marcações de reunião (etiquetas "Reunião agendada"/"Reunião realizada",
   * acelera_0013): quando cada uma apareceu. Ausente = o lead não tem a marca.
   */
  reuniaoAgendadaEm?: string | null;
  reuniaoRealizadaEm?: string | null;
}

export interface EntradaEmEtapa {
  leadId: string;
  paraEtapaId: string;
  em: string;
}

/**
 * As etapas de reunião pelo nome. A CONTAGEM de reunião agendada/realizada
 * não usa mais isto: vem da marcação do lead (etiquetas, acelera_0013), que
 * a equipe também põe à mão quando o card pulou a etapa. Regra do Danilo
 * (01/12/2026). Aqui fica para avisar quando o funil não tem as etapas.
 */
export interface EtapasChave {
  reuniao: Set<string>;
  compareceu: Set<string>;
  ganha: Set<string>;
}

export interface ContagemDoFunil {
  novos: number;
  responderam: number;
  reuniao: number;
  compareceram: number;
  fecharam: number;
}

function dentro(iso: string, j: Janela): boolean {
  const t = new Date(iso).getTime();
  return t >= j.de.getTime() && t < j.ate.getTime();
}

/** Um lead que entrou numa etapa do funil, e quando. */
export interface LeadNaEtapa {
  id: string;
  /** Quando entrou nesta etapa; `null` quando está nela sem mudança registrada. */
  entrouEm: string | null;
}

/**
 * Os leads de cada etapa — a mesma conta do número do painel, então a lista
 * que abre ao clicar numa etapa sempre bate com o número dela.
 *
 * `leads` traz TODOS os leads citados (criados no período e os que se
 * moveram nele); `entradas` todas as mudanças de etapa desses leads;
 * `primeiraResposta` a primeira mensagem recebida de cada contato.
 */
export function leadsDoFunil(input: {
  modo: Modo;
  janela: Janela;
  etapas: EtapasChave;
  leads: LeadDoFunil[];
  entradas: EntradaEmEtapa[];
  primeiraResposta: Map<string, string>;
  filtro?: (l: LeadDoFunil) => boolean;
}): Record<keyof ContagemDoFunil, LeadNaEtapa[]> {
  const { modo, janela, etapas, primeiraResposta } = input;
  const leads = input.filtro ? input.leads.filter(input.filtro) : input.leads;
  const novos = leads.filter((l) => dentro(l.criadoEm, janela));

  const entradasPorLead = new Map<string, EntradaEmEtapa[]>();
  for (const e of input.entradas) {
    const lista = entradasPorLead.get(e.leadId) ?? [];
    lista.push(e);
    entradasPorLead.set(e.leadId, lista);
  }
  /** Primeira entrada do lead num conjunto de etapas (no período, se pedido). */
  const primeiraEntrada = (leadId: string, alvo: Set<string>, soNoPeriodo: boolean): string | null => {
    const datas = (entradasPorLead.get(leadId) ?? [])
      .filter((e) => alvo.has(e.paraEtapaId) && (!soNoPeriodo || dentro(e.em, janela)))
      .map((e) => e.em)
      .sort();
    return datas[0] ?? null;
  };
  const porData = (a: LeadNaEtapa, b: LeadNaEtapa) => (a.entrouEm ?? "").localeCompare(b.entrouEm ?? "");

  const novosNaEtapa = novos.map((l) => ({ id: l.id, entrouEm: l.criadoEm })).sort(porData);

  // Reunião agendada/realizada vêm da MARCAÇÃO do lead, não da etapa atual.
  const marcados = (
    de: LeadDoFunil[],
    data: (l: LeadDoFunil) => string | null | undefined,
    soNoPeriodo: boolean,
  ) =>
    de
      .filter((l) => {
        const d = data(l);
        return Boolean(d) && (!soNoPeriodo || dentro(d as string, janela));
      })
      .map((l) => ({ id: l.id, entrouEm: data(l) ?? null }))
      .sort(porData);

  if (modo === "coorte") {
    return {
      novos: novosNaEtapa,
      responderam: novos
        .filter((l) => l.contatoId && primeiraResposta.has(l.contatoId))
        .map((l) => ({ id: l.id, entrouEm: primeiraResposta.get(l.contatoId as string) ?? null }))
        .sort(porData),
      reuniao: marcados(novos, (l) => l.reuniaoAgendadaEm, false),
      compareceram: marcados(novos, (l) => l.reuniaoRealizadaEm, false),
      fecharam: novos
        .filter((l) => etapas.ganha.has(l.etapaId))
        .map((l) => ({ id: l.id, entrouEm: primeiraEntrada(l.id, etapas.ganha, false) }))
        .sort(porData),
    };
  }

  const entraramNo = (alvo: Set<string>) =>
    leads
      .map((l) => ({ id: l.id, entrouEm: primeiraEntrada(l.id, alvo, true) }))
      .filter((x) => x.entrouEm !== null)
      .sort(porData);
  // Um por contato: a primeira resposta é do contato, não do negócio.
  const vistos = new Set<string>();
  const responderam: LeadNaEtapa[] = [];
  for (const l of [...leads].sort((a, b) => a.criadoEm.localeCompare(b.criadoEm))) {
    const primeira = l.contatoId ? primeiraResposta.get(l.contatoId) : undefined;
    if (!l.contatoId || !primeira || !dentro(primeira, janela) || vistos.has(l.contatoId)) continue;
    vistos.add(l.contatoId);
    responderam.push({ id: l.id, entrouEm: primeira });
  }
  return {
    novos: novosNaEtapa,
    responderam: responderam.sort(porData),
    reuniao: marcados(leads, (l) => l.reuniaoAgendadaEm, true),
    compareceram: marcados(leads, (l) => l.reuniaoRealizadaEm, true),
    fecharam: entraramNo(etapas.ganha),
  };
}

/** Conta as etapas: o tamanho de cada lista de `leadsDoFunil`. */
export function contarFunil(input: Parameters<typeof leadsDoFunil>[0]): ContagemDoFunil {
  const listas = leadsDoFunil(input);
  return {
    novos: listas.novos.length,
    responderam: listas.responderam.length,
    reuniao: listas.reuniao.length,
    compareceram: listas.compareceram.length,
    fecharam: listas.fecharam.length,
  };
}

// ─── Números do painel ──────────────────────────────────────────────────────

/** Variação % de `antes` para `agora`; `null` quando não há base. */
export function variacao(agora: number, antes: number): number | null {
  if (!antes) return null;
  return ((agora - antes) / antes) * 100;
}

/** Fração de `parte` em `todo`, em %; `null` sem base. */
export function taxa(parte: number, todo: number): number | null {
  return todo ? (parte / todo) * 100 : null;
}

/** Custo por unidade; `null` quando não houve unidade ou gasto. */
export function custoPor(gasto: number | null, quantidade: number): number | null {
  if (gasto === null || !quantidade) return null;
  return gasto / quantidade;
}

/** Soma o `spend` (texto) das linhas de insight do Meta. */
export function somarGasto(linhas: Array<{ spend?: string | null }>): number {
  return linhas.reduce((s, l) => s + (Number(l.spend) || 0), 0);
}

/** Referência do comercial: a conversão que se espera em cada passagem. */
export const IDEAL = { agendamento: 20, comparecimento: 75, venda: 30 } as const;

/** Etapas-chave: "Reunião marcada" e "Reunião feita" pelo nome; ganha pela flag. */
export function acharEtapasChave(
  etapas: Array<{ id: string; name: string; is_won: boolean; is_lost?: boolean; position?: number }>,
): EtapasChave {
  const normal = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .trim()
      .toLowerCase();
  const pelo = (nome: string) => new Set(etapas.filter((e) => normal(e.name) === nome).map((e) => e.id));
  return {
    reuniao: pelo("reuniao marcada"),
    compareceu: pelo("reuniao feita"),
    ganha: new Set(etapas.filter((e) => e.is_won).map((e) => e.id)),
  };
}

/** Lê destino de um `stage_changed` nas duas grafias de payload. */
export function destinoDaMudanca(payload: Record<string, unknown> | null | undefined): string | null {
  const v = payload?.to_stage_id ?? payload?.para;
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Leads que o PRÓPRIO Meta contou (formulário instantâneo e afins). Um tipo
 * por linha, para não somar o mesmo lead duas vezes: `lead` já agrupa os
 * outros quando vem; senão cai no agrupado do formulário.
 */
export function somarLeadsDoMeta(
  linhas: Array<{ actions?: Array<{ action_type?: string; value?: string }> }>,
): number {
  const ORDEM = ["lead", "onsite_conversion.lead_grouped", "leadgen_grouped"];
  return linhas.reduce((s, l) => {
    const acoes = l.actions ?? [];
    for (const tipo of ORDEM) {
      const a = acoes.find((x) => x.action_type === tipo);
      if (a) return s + (Number(a.value) || 0);
    }
    return s;
  }, 0);
}

// ─── Eventos que o Meta recebeu ─────────────────────────────────────────────

/** Um envio da API de Conversões (`ad_conversion_dispatches`). */
export interface EnvioAoMeta {
  leadId: string | null;
  /** `MetaEtapa:<id da etapa>` ou o evento de venda (ex.: `Purchase`). */
  eventName: string;
  status: string;
  /** Quando foi tentado; cai em `criadoEm` se ainda não foi. */
  em: string;
}

export interface EventosDoDegrau {
  /** Leads com evento aceito pelo Meta (`sent`). */
  recebidos: number;
  /** Leads cujo evento falhou e não foi aceito depois. */
  falharam: number;
  /** Leads cujo evento o CRM pulou (sem dado para casar, regra desligada…). */
  pulados: number;
}

export type Degrau = keyof ContagemDoFunil;

/**
 * Qual etapa do funil dispara o evento de cada degrau. "Novos" é a etapa de
 * entrada (menor posição); "responderam" é "Em atendimento" (pelo nome: o
 * funil pode ter etapas no meio, como uma de teste);
 * reunião e comparecimento são as próprias etapas-chave; venda é a etapa
 * ganha, mais o evento de venda que não carrega etapa.
 */
export function etapasDosEventos(
  etapas: Array<{ id: string; name: string; is_won: boolean; is_lost?: boolean; position?: number }>,
): Record<Degrau, Set<string>> {
  const normal = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim()
      .toLowerCase();
  const abertas = etapas
    .filter((e) => !e.is_lost && !e.is_won)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const pelo = (nome: string) => new Set(etapas.filter((e) => normal(e.name) === nome).map((e) => e.id));
  return {
    novos: new Set(abertas.slice(0, 1).map((e) => e.id)),
    responderam: pelo("em atendimento"),
    reuniao: pelo("reuniao marcada"),
    compareceram: pelo("reuniao feita"),
    fecharam: new Set(etapas.filter((e) => e.is_won).map((e) => e.id)),
  };
}

/** Conta, por degrau, os leads com evento aceito e com evento falho no período. */
export function contarEventosDoMeta(input: {
  envios: EnvioAoMeta[];
  etapasPorDegrau: Record<Degrau, Set<string>>;
  janela: Janela;
}): Record<Degrau, EventosDoDegrau> {
  const PREFIXO = "MetaEtapa:";
  const degrauDo = (evento: string): Degrau | null => {
    if (!evento.startsWith(PREFIXO)) return "fecharam"; // evento de venda
    const etapa = evento.slice(PREFIXO.length);
    for (const [degrau, ids] of Object.entries(input.etapasPorDegrau) as Array<[Degrau, Set<string>]>) {
      if (ids.has(etapa)) return degrau;
    }
    return null;
  };
  const aceitos = new Map<Degrau, Set<string>>();
  const falhos = new Map<Degrau, Set<string>>();
  const pulados = new Map<Degrau, Set<string>>();
  for (const e of input.envios) {
    if (!e.leadId || !dentro(e.em, input.janela)) continue;
    const degrau = degrauDo(e.eventName);
    if (!degrau) continue;
    const alvo =
      e.status === "sent" ? aceitos : e.status === "failed" ? falhos : e.status === "skipped" ? pulados : null;
    if (!alvo) continue;
    if (!alvo.has(degrau)) alvo.set(degrau, new Set());
    alvo.get(degrau)?.add(e.leadId);
  }
  const degraus: Degrau[] = ["novos", "responderam", "reuniao", "compareceram", "fecharam"];
  return Object.fromEntries(
    degraus.map((d) => {
      const ok = aceitos.get(d) ?? new Set<string>();
      const fora = (m: Map<Degrau, Set<string>>) => [...(m.get(d) ?? [])].filter((id) => !ok.has(id)).length;
      return [d, { recebidos: ok.size, falharam: fora(falhos), pulados: fora(pulados) }];
    }),
  ) as Record<Degrau, EventosDoDegrau>;
}

/**
 * Leads que ENTRARAM na etapa do evento dentro do período e não têm envio
 * nenhum ao Meta para ela (nem aceito, nem falho, nem pulado). É o "o CRM
 * esqueceu de avisar". "Novos" fica de fora: criação não é mudança de etapa.
 */
export function contarSemEnvio(input: {
  envios: EnvioAoMeta[];
  entradas: EntradaEmEtapa[];
  etapasPorDegrau: Record<Degrau, Set<string>>;
  janela: Janela;
}): Partial<Record<Degrau, number>> {
  const PREFIXO = "MetaEtapa:";
  const comEnvio = new Map<Degrau, Set<string>>();
  for (const e of input.envios) {
    if (!e.leadId) continue;
    const etapa = e.eventName.startsWith(PREFIXO) ? e.eventName.slice(PREFIXO.length) : null;
    for (const [degrau, ids] of Object.entries(input.etapasPorDegrau) as Array<[Degrau, Set<string>]>) {
      const casa = etapa ? ids.has(etapa) : degrau === "fecharam";
      if (!casa) continue;
      if (!comEnvio.has(degrau)) comEnvio.set(degrau, new Set());
      comEnvio.get(degrau)?.add(e.leadId);
    }
  }
  const out: Partial<Record<Degrau, number>> = {};
  for (const degrau of ["responderam", "reuniao", "compareceram", "fecharam"] as const) {
    const alvo = input.etapasPorDegrau[degrau];
    if (alvo.size === 0) continue;
    const entraram = new Set(
      input.entradas
        .filter((x) => alvo.has(x.paraEtapaId) && dentro(x.em, input.janela))
        .map((x) => x.leadId),
    );
    const enviados = comEnvio.get(degrau) ?? new Set<string>();
    out[degrau] = [...entraram].filter((id) => !enviados.has(id)).length;
  }
  return out;
}
