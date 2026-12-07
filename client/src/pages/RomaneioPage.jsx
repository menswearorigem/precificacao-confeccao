import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Truck, ClipboardList, AlertTriangle, RefreshCw, Clock, PackageCheck, Timer, CalendarDays,
  History, Gauge, ChevronDown, Utensils, Scissors, CheckCircle2, XCircle, Search, PackageX, Send,
} from 'lucide-react';
import { api } from '../api/client';
import { EstadoVazio, Skeleton, CampoBusca, DateInput, Paginacao } from '../components/ui';
import { useTabela } from '../lib/useTabela';
import { formatQtd, plural } from '../lib/format';
import { SeloPlataforma, CanalMarketplace, indiceDeLojas, nomeDaLoja } from '../lib/canalMarketplace';

// "MELI Origem", "Shopee Origem": a casa tem mais de uma loja por plataforma.
const loja = (nome, canal) => nomeDaLoja({ nome, marketplace: canal }, canal);
import RomaneioPapel from '../components/RomaneioPapel';
import '../styles/expedicao.css';

// Marketplace › Romaneio — a expedição do dia (repaginada em 28/09/2026).
//
// A aba estava em desuso porque TODO pedido aparecia atrasado: o "prazo" era
// a entrada do pedido no Hub + um número de horas digitado, e só o romaneio de
// papel parava o relógio. Agora o prazo, a modalidade e a hora em que a
// transportadora pegou o pacote vêm da própria plataforma (migration 0094,
// lib/expedicaoSync.js). Nada é estimado: onde a plataforma não disse, a tela
// diz que ela não disse (REGRA 2).
//
// Sub-abas: Hoje (cartão por loja + pendências), Enviados por dia, Coletas
// (previsto × real), Indicadores (no prazo, ciclo, mapa de horário) e o
// Romaneio de papel, que continua como era.

const BASE = '/romaneios';
const FUSO = 'America/Sao_Paulo';
const mensagem = (e) => e?.data?.error || e?.data?.erro || e?.message || 'Erro inesperado.';

const SUBABAS = [
  { chave: 'hoje', label: 'Hoje', Icone: Clock },
  { chave: 'enviados', label: 'Enviados por dia', Icone: CalendarDays },
  { chave: 'coletas', label: 'Coletas', Icone: History },
  { chave: 'indicadores', label: 'Indicadores', Icone: Gauge },
  { chave: 'papel', label: 'Romaneio de papel', Icone: ClipboardList },
];

const SITUACAO = {
  atrasado: { rotulo: 'Atrasados', curto: 'Atrasado', classe: 'exp-tom-atraso' },
  apertado: { rotulo: 'Vencem hoje', curto: 'Vence hoje', classe: 'exp-tom-hoje' },
  no_prazo: { rotulo: 'No prazo', curto: 'No prazo', classe: 'exp-tom-ok' },
  sem_prazo: { rotulo: 'Sem prazo da plataforma', curto: 'Sem prazo', classe: 'exp-tom-neutro' },
};

const MODALIDADE = { coleta: 'Coleta', agencia: 'Agência', flex: 'Flex', full: 'Full', outro: 'Outro' };
const ETAPA = { a_enviar: 'A preparar', pronto: 'Etiqueta pronta', enviado: 'Enviado', entregue: 'Entregue', cancelado: 'Cancelado' };
const FONTE = { plataforma: 'bipe da transportadora', romaneio: 'romaneio de papel', detectado: 'aproximada: quando o Hub viu' };
const DIAS_SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

// ------------------------------------------------------------ hora de Brasília
const fmtHora = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
const fmtDiaIso = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO });
const fmtDiaCurto = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, weekday: 'short', day: '2-digit', month: '2-digit' });

function hora(v) { return v ? fmtHora.format(new Date(v)) : '—'; }
function diaIso(v) { return fmtDiaIso.format(v instanceof Date ? v : new Date(v)); }
function somarDias(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function diaBr(iso) { const [a, m, d] = String(iso).split('-'); return `${d}/${m}${a ? '' : ''}`; }

// "hoje 14:00", "amanhã 09:00", "ontem 15:42", "sex. 26/09 14:00"
function quando(v, agora = Date.now()) {
  if (!v) return '—';
  const hoje = diaIso(new Date(agora));
  const d = diaIso(v);
  const h = hora(v);
  if (d === hoje) return `hoje ${h}`;
  if (d === somarDias(hoje, 1)) return `amanhã ${h}`;
  if (d === somarDias(hoje, -1)) return `ontem ${h}`;
  return `${fmtDiaCurto.format(new Date(v))} ${h}`;
}

function duracao(min) {
  const m = Math.abs(Math.round(min));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}`;
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
}

function falta(v, agora = Date.now()) {
  if (!v) return null;
  const min = (new Date(v).getTime() - agora) / 60000;
  return min >= 0 ? { texto: `faltam ${duracao(min)}`, atrasado: false, min } : { texto: `atrasado ${duracao(min)}`, atrasado: true, min };
}

// O corte da casa (HH:MM) de hoje como instante.
function corteHoje(hhmm, agora = Date.now()) {
  if (!hhmm) return null;
  return new Date(`${diaIso(new Date(agora))}T${hhmm}:00-03:00`);
}

// ================================================================ página
export default function RomaneioPage() {
  const [params, setParams] = useSearchParams();
  const aba = SUBABAS.some((s) => s.chave === params.get('aba')) ? params.get('aba') : 'hoje';
  const [agora, setAgora] = useState(Date.now());
  const [hoje, setHoje] = useState(null);
  const [pend, setPend] = useState(null);
  const [erro, setErro] = useState('');
  const [sincronizando, setSincronizando] = useState(false);
  const [aviso, setAviso] = useState('');

  useEffect(() => { const t = setInterval(() => setAgora(Date.now()), 30000); return () => clearInterval(t); }, []);

  const carregar = useCallback(async () => {
    setErro('');
    try {
      const [h, p] = await Promise.all([api.get(`${BASE}/expedicao/hoje`), api.get(`${BASE}/expedicao/pendencias`)]);
      setHoje(h); setPend(p);
    } catch (e) { setErro(mensagem(e)); }
  }, []);
  useEffect(() => { carregar(); const t = setInterval(carregar, 5 * 60000); return () => clearInterval(t); }, [carregar]);

  const indiceLojas = useMemo(() => indiceDeLojas((hoje?.cartoes || []).map((c) => ({
    id: c.integracao_id, nome: c.loja, marketplace: c.canal,
  }))), [hoje]);

  async function sincronizar() {
    setSincronizando(true); setAviso(''); setErro('');
    try {
      const r = await api.post(`${BASE}/expedicao/sincronizar`);
      const falhas = (r.lojas || []).filter((l) => l.erro);
      const lidos = (r.lojas || []).reduce((s, l) => s + (l.gravados || 0), 0);
      setAviso(falhas.length
        ? `${plural(lidos, 'pedido relido', 'pedidos relidos')}. Falhou: ${falhas.map((f) => `${f.loja} (${f.erro})`).join('; ')}`
        : `${plural(lidos, 'pedido relido', 'pedidos relidos')} nas plataformas.`);
      await carregar();
    } catch (e) { setErro(mensagem(e)); } finally { setSincronizando(false); }
  }

  function trocarAba(chave) { setParams(chave === 'hoje' ? {} : { aba: chave }, { replace: true }); }

  const atrasados = pend?.resumo?.atrasado || 0;

  return (
    <div className="pagina exp">
      <header className="pagina-topo">
        <div>
          <h1><Truck size={22} /> Expedição</h1>
          <p className="ink-soft">
            Prazo e coleta como a plataforma registra. {hoje && <>Agora: {hora(agora)} · almoço {hoje.almoco.de}–{hoje.almoco.ate}</>}
          </p>
        </div>
        <div className="pagina-acoes">
          <button type="button" className="btn btn-primary" onClick={sincronizar} disabled={sincronizando}>
            <RefreshCw size={15} className={sincronizando ? 'girando' : ''} /> {sincronizando ? 'Lendo as plataformas…' : 'Atualizar das plataformas'}
          </button>
        </div>
      </header>

      <div className="subtab-row">
        {SUBABAS.map((s) => (
          <button key={s.chave} type="button" className={`subtab-btn${aba === s.chave ? ' active' : ''}`} onClick={() => trocarAba(s.chave)}>
            <s.Icone size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            {s.label}
            {s.chave === 'hoje' && atrasados > 0 && <span className="exp-contador">{atrasados}</span>}
          </button>
        ))}
      </div>

      {erro && <p className="erro-inline">{erro}</p>}
      {aviso && <p className="aviso-inline">{aviso}</p>}

      {aba === 'hoje' && <AbaHoje hoje={hoje} pend={pend} agora={agora} indiceLojas={indiceLojas} aoMudarCorte={carregar} />}
      {aba === 'enviados' && <AbaEnviados agora={agora} indiceLojas={indiceLojas} />}
      {aba === 'coletas' && <AbaColetas />}
      {aba === 'indicadores' && <AbaIndicadores />}
      {aba === 'papel' && <RomaneioPapel pendentesTodos={pend?.itens || []} indiceLojas={indiceLojas} aoMudar={carregar} />}

      <ComoCalcula />
    </div>
  );
}

// ================================================================ Hoje
// Repaginada em 07/12/2026. A tela responde, de cima para baixo:
//   1. Como está o dia? (painel escuro: total, situação, próximo corte)
//   2. Quando cada loja fecha, a coleta passa e o prazo vence? (linha do dia)
//   3. O que falta sair? (pendências em LOTES: loja + mesmo prazo)
const NOME_CANAL = { mercado_livre: 'Mercado Livre', shopee: 'Shopee', tiktok_shop: 'TikTok Shop', shein: 'Shein' };
const ORDEM_SIT = { atrasado: 0, apertado: 1, no_prazo: 2, sem_prazo: 3 };
const INI = 7 * 60;
const FIM = 24 * 60;
const fmtDiaLongo = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, weekday: 'long', day: '2-digit', month: '2-digit' });
const minDe = (hhmm) => { if (!hhmm) return null; const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };
const pos = (min) => Math.min(100, Math.max(0, ((min - INI) / (FIM - INI)) * 100));
const minHoje = (v, agora) => (v && diaIso(v) === diaIso(new Date(agora)) ? minDe(hora(v)) : null);

function AbaHoje({ hoje, pend, agora, indiceLojas, aoMudarCorte }) {
  const [situacao, setSituacao] = useState('');
  const [lojaSel, setLojaSel] = useState(null);
  const [busca, setBusca] = useState('');

  const filtrados = useMemo(() => {
    const alvo = busca.trim().toLowerCase();
    return (pend?.itens || [])
      .filter((i) => !situacao || i.situacao_coleta === situacao)
      .filter((i) => !lojaSel || i.origem_integracao_id === lojaSel)
      .filter((i) => !alvo || [i.numero, i.origem_pedido_id, i.loja, i.transportadora, (i.codigos_rastreio || []).join(' ')]
        .some((c) => String(c || '').toLowerCase().includes(alvo)));
  }, [pend, situacao, lojaSel, busca]);

  // Lote = mesma loja + mesmo prazo. 85 pedidos do ML que vencem às 15:00
  // viram UMA linha, que abre para mostrar os pedidos.
  const lotes = useMemo(() => {
    const m = new Map();
    for (const i of filtrados) {
      const k = `${i.origem_integracao_id}|${i.coletar_ate || 'sem'}|${i.coletar_ate ? '' : i.situacao_coleta}`;
      if (!m.has(k)) m.set(k, { chave: k, id: i.origem_integracao_id, canal: i.canal, loja: i.loja, prazo: i.coletar_ate, situacao: i.situacao_coleta, itens: [] });
      const g = m.get(k);
      g.itens.push(i);
      if ((ORDEM_SIT[i.situacao_coleta] ?? 9) < (ORDEM_SIT[g.situacao] ?? 9)) g.situacao = i.situacao_coleta;
    }
    return [...m.values()].sort((a, b) => (ORDEM_SIT[a.situacao] - ORDEM_SIT[b.situacao])
      || String(a.prazo || '9').localeCompare(String(b.prazo || '9')) || b.itens.length - a.itens.length);
  }, [filtrados]);

  if (!hoje || !pend) return <Skeleton height={260} />;

  const irParaLista = () => document.getElementById('exp-pendencias')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const escolherSituacao = (s) => { setSituacao(situacao === s ? '' : s); irParaLista(); };
  const escolherLoja = (id) => { setLojaSel(lojaSel === id ? null : id); irParaLista(); };
  const lojaAtiva = hoje.cartoes.find((c) => c.integracao_id === lojaSel);

  return (
    <>
      <PainelDoDia hoje={hoje} pend={pend} agora={agora} situacao={situacao} aoEscolher={escolherSituacao} />

      {pend.cancelados_embalados?.length > 0 && (
        <div className="exp-alerta exp-tom-atraso">
          <PackageX size={18} />
          <div>
            <strong>Tirar da mesa: {plural(pend.cancelados_embalados.length, 'pedido cancelado', 'pedidos cancelados')} depois de conferido</strong>
            <p>{pend.cancelados_embalados.map((c) => `${c.origem_pedido_id || c.numero} (${c.loja ? loja(c.loja, c.canal) : c.canal})`).join(' · ')}</p>
          </div>
        </div>
      )}

      <LinhaDoDia hoje={hoje} agora={agora} lojaSel={lojaSel} aoEscolher={escolherLoja} aoMudarCorte={aoMudarCorte} />

      {hoje.sem_loja?.pendentes > 0 && (
        <p className="aviso-inline">
          <AlertTriangle size={14} /> {plural(hoje.sem_loja.pendentes, 'pedido veio', 'pedidos vieram')} de planilha, sem loja ligada.
          Não dá para perguntar o prazo à plataforma: eles aparecem como “sem prazo”.
        </p>
      )}

      <section className="exp-bloco" id="exp-pendencias">
        <header className="exp-bloco-cab">
          <div>
            <h2>O que falta sair</h2>
            <p>Agrupado por loja e prazo. Clique num lote para ver os pedidos.</p>
          </div>
          <CampoBusca valor={busca} onChange={setBusca} placeholder="Pedido, loja ou rastreio" />
        </header>

        <div className="exp-filtros">
          <button type="button" className={`exp-fil${!situacao ? ' ativo' : ''}`} onClick={() => setSituacao('')}>
            Todos <b>{(pend.itens || []).length}</b>
          </button>
          {Object.entries(SITUACAO).map(([k, s]) => (
            <button key={k} type="button" className={`exp-fil ${s.classe}${situacao === k ? ' ativo' : ''}`} onClick={() => setSituacao(situacao === k ? '' : k)}>
              <i /> {s.rotulo} <b>{pend.resumo[k] || 0}</b>
            </button>
          ))}
          {lojaAtiva && (
            <button type="button" className="exp-fil ativo exp-fil-loja" onClick={() => setLojaSel(null)} title="Tirar o filtro de loja">
              <SeloPlataforma chave={lojaAtiva.canal} size={14} /> {loja(lojaAtiva.loja, lojaAtiva.canal)} <XCircle size={13} />
            </button>
          )}
        </div>

        {lotes.length === 0 && (
          <EstadoVazio Icone={PackageCheck} titulo="Nada pendente aqui" descricao="Tudo o que a plataforma cobra já saiu, ou o filtro não achou nada." />
        )}
        <div className="exp-lotes">
          {lotes.map((g, n) => <Lote key={g.chave} g={g} agora={agora} abertoInicial={Boolean(busca.trim()) || (n === 0 && g.situacao === 'atrasado')} />)}
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------- painel
function PainelDoDia({ hoje, pend, agora, situacao, aoEscolher }) {
  const total = (pend.itens || []).length;
  const enviados = hoje.cartoes.reduce((s, c) => s + (c.enviados_hoje || 0), 0);
  const conferidos = pend.resumo.conferidos || 0;
  const atrasados = pend.resumo.atrasado || 0;
  const vencem = pend.resumo.apertado || 0;
  const feito = enviados + total ? Math.round((enviados / (enviados + total)) * 100) : 0;
  const prox = hoje.cartoes
    .map((c) => ({ c, corte: corteHoje(c.corte_casa, agora) }))
    .filter((x) => x.corte && x.corte.getTime() > agora && x.c.pendentes > 0)
    .sort((a, b) => a.corte - b.corte)[0];
  const fp = prox ? falta(prox.corte, agora) : null;

  let frase;
  if (atrasados > 0) frase = <><b className="exp-txt-atraso">{plural(atrasados, 'pedido passou', 'pedidos passaram')} do prazo</b> da plataforma. Esses saem primeiro.</>;
  else if (vencem > 0) frase = <>Nenhum atrasado. <b>{plural(vencem, 'pedido vence', 'pedidos vencem')} hoje</b> e precisam sair antes do prazo.</>;
  else if (total > 0) frase = <>Nenhum atrasado e nada vence hoje. Dá para adiantar.</>;
  else frase = <>Tudo o que as plataformas cobram já saiu. Dia limpo.</>;

  const tiles = [
    { k: 'atrasado', rotulo: 'Atrasados', n: atrasados, Icone: AlertTriangle },
    { k: 'apertado', rotulo: 'Vencem hoje', n: vencem, Icone: Timer },
    { k: 'no_prazo', rotulo: 'No prazo', n: pend.resumo.no_prazo || 0, Icone: CheckCircle2 },
    { k: 'sem_prazo', rotulo: 'Sem prazo', n: pend.resumo.sem_prazo || 0, Icone: Clock },
  ];

  return (
    <section className="exp-painel">
      <div className="exp-painel-main">
        <span className="exp-painel-data">{fmtDiaLongo.format(new Date(agora))} · agora {hora(agora)} · almoço {hoje.almoco.de}–{hoje.almoco.ate}</span>
        <h2><b>{total}</b> {total === 1 ? 'pedido para sair' : 'pedidos para sair'}</h2>
        <p className="exp-painel-frase">{frase}</p>
        <div className="exp-progresso">
          <div className="exp-progresso-barra"><i style={{ width: `${feito}%` }} /></div>
          <span><b>{enviados}</b> enviados hoje · <b>{conferidos}</b> conferidos na mesa · {feito}% do dia saiu</span>
        </div>
      </div>

      <div className="exp-painel-tiles">
        {tiles.map((t) => (
          <button
            key={t.k} type="button"
            className={`exp-tile ${SITUACAO[t.k].classe}${t.n === 0 ? ' zero' : ''}${situacao === t.k ? ' ativo' : ''}`}
            onClick={() => t.n > 0 && aoEscolher(t.k)} disabled={t.n === 0}
          >
            <t.Icone size={16} />
            <b>{t.n}</b>
            <span>{t.rotulo}</span>
          </button>
        ))}
      </div>

      <div className="exp-painel-prox">
        <span className="exp-painel-prox-rot"><Scissors size={14} /> Próximo corte da casa</span>
        {prox ? (
          <>
            <strong>{prox.c.corte_casa}</strong>
            <span className="exp-painel-prox-loja"><SeloPlataforma chave={prox.c.canal} size={16} /> {loja(prox.c.loja, prox.c.canal)}</span>
            <span className="exp-painel-prox-falta">{fp ? fp.texto : ''} · {plural(prox.c.pendentes, 'pedido', 'pedidos')} na casa</span>
          </>
        ) : <span className="exp-painel-prox-loja">Os cortes de hoje já passaram.</span>}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- linha do dia
function LinhaDoDia({ hoje, agora, lojaSel, aoEscolher, aoMudarCorte }) {
  const agoraMin = minDe(hora(agora));
  const horas = [];
  for (let h = 8; h <= 24; h += 2) horas.push(h);
  const temShein = hoje.cartoes.some((c) => c.canal === 'shein');
  return (
    <section className="exp-bloco">
      <header className="exp-bloco-cab">
        <div>
          <h2>Linha do dia por loja</h2>
          <p>Quando a casa fecha cada loja, quando a coleta passa e quando vence o prazo. Clique na loja para filtrar os pedidos.</p>
        </div>
        <div className="exp-legenda">
          <span><i className="lg-corte" /> Corte da casa</span>
          <span><i className="lg-coleta" /> Coleta</span>
          <span><i className="lg-passou" /> Coleta passou</span>
          <span><i className="lg-prazo" /> Prazo</span>
          <span><i className="lg-almoco" /> Almoço</span>
        </div>
      </header>

      <div className="exp-quadro">
        <div className="exp-quadro-eixo">
          <span className="exp-quadro-eixo-vazio" />
          <div className="exp-eixo">
            {horas.map((h) => <small key={h} style={{ left: `${pos(h * 60)}%` }}>{String(h % 24).padStart(2, '0')}h</small>)}
            {agoraMin >= INI && <b className="exp-eixo-agora" style={{ left: `${pos(agoraMin)}%` }}>agora {hora(agora)}</b>}
          </div>
        </div>
        {hoje.cartoes.map((c) => (
          <LinhaLoja key={c.integracao_id} c={c} agora={agora} agoraMin={agoraMin} ativa={lojaSel === c.integracao_id} aoEscolher={() => aoEscolher(c.integracao_id)} />
        ))}
        {!temShein && (
          <div className="exp-quadro-linha exp-off" data-canal="shein">
            <div className="exp-loja-col"><span className="exp-loja-selo"><SeloPlataforma chave="shein" size={20} /></span><div className="exp-loja-txt"><strong>Shein</strong><small>Nenhuma loja Shein conectada.</small></div></div>
            <div className="exp-trilha" />
          </div>
        )}
      </div>

      <CortesDaCasa cortes={hoje.cortes} aoMudar={aoMudarCorte} />
    </section>
  );
}

function LinhaLoja({ c, agora, agoraMin, ativa, aoEscolher }) {
  const total = c.pendentes || 0;
  const atras = c.atrasados || 0;
  const venc = c.vencem_hoje || 0;
  const sem = c.sem_prazo || 0;
  const ok = Math.max(0, total - atras - venc - sem);
  const parte = (n) => `${total ? (n / total) * 100 : 0}%`;
  const corte = minDe(c.corte_casa);
  const prazoMin = minHoje(c.proximo_prazo, agora);
  const prazoDepois = c.proximo_prazo && prazoMin == null && new Date(c.proximo_prazo).getTime() > agora;
  const janela = c.agenda_hoje?.de ? [minDe(c.agenda_hoje.de), minDe(c.agenda_hoje.ate)] : null;
  const tipico = !janela && c.horario_tipico ? minDe(c.horario_tipico) : null;
  const passou = c.passou_hoje ? [minDe(c.passou_hoje.primeira), minDe(c.passou_hoje.ultima)] : null;
  const lado = (min) => (pos(min) > 88 ? ' fim' : pos(min) < 6 ? ' ini' : '');

  return (
    <div className={`exp-quadro-linha${ativa ? ' ativa' : ''}`} data-canal={c.canal}>
      <button type="button" className="exp-loja-col" onClick={aoEscolher} title="Filtrar os pedidos desta loja">
        <span className="exp-loja-selo"><SeloPlataforma chave={c.canal} size={20} /></span>
        <div className="exp-loja-txt">
          <strong>{loja(c.loja, c.canal)} {c.alerta_almoco && <span className="exp-selo-almoco" title="A coleta costuma cair na hora do almoço"><Utensils size={11} /> almoço</span>}</strong>
          <div className="exp-loja-num">
            <b>{total}</b> para sair
            {atras > 0 && <em className="exp-txt-atraso">{atras} atrasados</em>}
            {venc > 0 && <em className="exp-txt-hoje">{venc} hoje</em>}
          </div>
          <div className="exp-barra-sit">
            {atras > 0 && <i className="exp-tom-atraso" style={{ width: parte(atras) }} />}
            {venc > 0 && <i className="exp-tom-hoje" style={{ width: parte(venc) }} />}
            {ok > 0 && <i className="exp-tom-ok" style={{ width: parte(ok) }} />}
            {sem > 0 && <i className="exp-tom-neutro" style={{ width: parte(sem) }} />}
          </div>
          <small>
            {plural(c.enviados_hoje, 'enviado', 'enviados')} hoje
            {c.conferidos_esperando > 0 && <> · {c.conferidos_esperando} na mesa</>}
            {!passou && c.passou_ultima && <> · última coleta {diaBr(c.passou_ultima.dia)}</>}
          </small>
          {c.sync?.ultimo_erro && <small className="exp-txt-atraso" title={c.sync.ultimo_erro}><XCircle size={11} /> falha ao ler a plataforma</small>}
          {!c.sync?.ultima_execucao && <small className="exp-txt-atraso"><Clock size={11} /> ainda não lida</small>}
        </div>
      </button>

      <div className="exp-trilha">
        <i className="exp-trilha-almoco" style={{ left: `${pos(720)}%`, width: `${pos(795) - pos(720)}%` }} />
        {agoraMin >= INI && <i className="exp-trilha-agora" style={{ left: `${pos(agoraMin)}%` }} />}
        {agoraMin > INI && <i className="exp-trilha-passado" style={{ width: `${pos(agoraMin)}%` }} />}

        {corte != null && (
          <span className={`exp-marca exp-marca-corte${corte < agoraMin ? ' passou' : ''}${lado(corte)}`} style={{ left: `${pos(corte)}%` }}>
            <Scissors size={11} /> {c.corte_casa}
          </span>
        )}

        {passou && (
          <span className="exp-faixa exp-faixa-passou" style={{ left: `${pos(passou[0])}%`, width: `max(${pos(passou[1]) - pos(passou[0])}%, 70px)` }}>
            <CheckCircle2 size={11} /> passou {c.passou_hoje.primeira}
          </span>
        )}
        {!passou && janela && (
          <span className="exp-faixa exp-faixa-coleta" style={{ left: `${pos(janela[0])}%`, width: `${pos(janela[1]) - pos(janela[0])}%` }}>
            <Truck size={11} /> {c.agenda_hoje.de}–{c.agenda_hoje.ate}
          </span>
        )}
        {!passou && tipico != null && (
          <span className={`exp-marca exp-marca-tipico${lado(tipico)}`} style={{ left: `${pos(tipico)}%` }} title="Horário em que a coleta costuma passar (últimos 14 dias)">
            <Truck size={11} /> ~{c.horario_tipico}
          </span>
        )}
        {!passou && !janela && tipico == null && (
          <span className="exp-trilha-nota">{c.agenda_trabalha_hoje === false ? 'sem coleta hoje' : 'coleta sem histórico ainda'}</span>
        )}

        {prazoMin != null && (
          <span className={`exp-marca exp-marca-prazo${lado(prazoMin)}`} style={{ left: `${pos(prazoMin)}%` }}>
            <Timer size={11} /> {hora(c.proximo_prazo)}
          </span>
        )}
        {prazoDepois && <span className="exp-marca exp-marca-prazo exp-marca-depois"><Timer size={11} /> {quando(c.proximo_prazo, agora)} →</span>}
      </div>
    </div>
  );
}

function CortesDaCasa({ cortes, aoMudar }) {
  const [editando, setEditando] = useState({});
  const [erro, setErro] = useState('');
  async function salvar(canal) {
    setErro('');
    try { await api.put(`${BASE}/prazos/${canal}`, { horario_corte: editando[canal] }); setEditando({ ...editando, [canal]: undefined }); aoMudar?.(); }
    catch (e) { setErro(mensagem(e)); }
  }
  const canais = ['mercado_livre', 'shopee', 'tiktok_shop', 'shein'];
  return (
    <div className="exp-cortes">
      <span className="exp-cortes-rot" title="Meta da casa, não o prazo da plataforma"><Scissors size={13} /> Corte da casa <small>(toque para mudar)</small></span>
      {canais.map((k) => (
        <label key={k} className="exp-corte" data-canal={k}>
          <SeloPlataforma chave={k} size={16} />
          <span>{NOME_CANAL[k]}</span>
          <input
            type="time" value={editando[k] ?? cortes?.[k] ?? ''}
            onChange={(e) => setEditando({ ...editando, [k]: e.target.value })}
            onBlur={() => editando[k] !== undefined && editando[k] !== cortes?.[k] && salvar(k)}
          />
        </label>
      ))}
      {erro && <p className="erro-inline">{erro}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- lote
function Lote({ g, agora, abertoInicial }) {
  const [aberto, setAberto] = useState(abertoInicial);
  const [todos, setTodos] = useState(false);
  useEffect(() => { setAberto(abertoInicial); }, [abertoInicial]);
  const s = SITUACAO[g.situacao] || SITUACAO.sem_prazo;
  const f = falta(g.prazo, agora);
  const conf = g.itens.filter((i) => i.conferido_em).length;
  const mostrar = todos ? g.itens : g.itens.slice(0, 48);
  return (
    <div className={`exp-lote ${s.classe}${aberto ? ' aberto' : ''}`} data-canal={g.canal}>
      <button type="button" className="exp-lote-cab" onClick={() => setAberto(!aberto)}>
        <span className="exp-lote-loja"><SeloPlataforma chave={g.canal} size={18} /> {g.loja ? loja(g.loja, g.canal) : 'Sem loja'}</span>
        <span className="exp-lote-prazo">
          <small>prazo</small>
          <b>{g.prazo ? quando(g.prazo, agora) : (g.itens[0]?.motivo_sem_prazo || 'não informado')}</b>
        </span>
        <span className="exp-lote-qtd"><b>{g.itens.length}</b> {g.itens.length === 1 ? 'pedido' : 'pedidos'}</span>
        <span className="exp-lote-conf">
          <span className="exp-lote-conf-barra"><i style={{ width: `${(conf / g.itens.length) * 100}%` }} /></span>
          <small>{conf} de {g.itens.length} conferidos</small>
        </span>
        <span className={`exp-pilula ${s.classe}`}>{f ? f.texto : s.curto}</span>
        <ChevronDown size={18} className={`exp-lote-seta${aberto ? ' virado' : ''}`} />
      </button>
      {aberto && (
        <div className="exp-lote-corpo">
          <ul className="exp-pedidos">
            {mostrar.map((i) => (
              <li key={i.pedido_id} className={i.conferido_em ? 'ok' : ''} title={[i.status_plataforma, i.substatus_plataforma].filter(Boolean).join(' / ')}>
                <span className="mono">{i.origem_pedido_id || i.numero}</span>
                <small>
                  {ETAPA[i.etapa] || 'não consultado'}
                  {i.modalidade ? ` · ${MODALIDADE[i.modalidade]}` : ''}
                  {i.pronto_ate && i.etapa === 'a_enviar' ? ` · etiqueta até ${hora(i.pronto_ate)}` : ''}
                </small>
                {i.conferido_em
                  ? <em className="exp-ped-ok"><CheckCircle2 size={12} /> conferido {hora(i.conferido_em)}</em>
                  : <em className="exp-ped-falta">falta conferir</em>}
              </li>
            ))}
          </ul>
          {g.itens.length > mostrar.length && (
            <button type="button" className="exp-ver-todos" onClick={() => setTodos(true)}>Mostrar os outros {g.itens.length - mostrar.length}</button>
          )}
        </div>
      )}
    </div>
  );
}

// ================================================================ peças comuns
// Repaginadas em 07/12/2026 no mesmo padrão da Hoje: painel escuro com o
// resumo → blocos claros. A cor da plataforma fica só no ícone; cor forte é
// sempre situação (vermelho atraso, laranja atenção, verde ok, cinza neutro).
const fmtDiaSemana = new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, weekday: 'long', day: '2-digit', month: '2-digit' });
const diaLongo = (iso) => fmtDiaSemana.format(new Date(`${iso}T12:00:00-03:00`));
const pctBr = (n, d) => (d ? `${(Math.round((n / d) * 1000) / 10).toLocaleString('pt-BR')}%` : '—');
const tomPct = (n, d) => (!d ? 'exp-tom-neutro' : n / d >= 0.95 ? 'exp-tom-ok' : n / d >= 0.85 ? 'exp-tom-hoje' : 'exp-tom-atraso');

function Segmentos({ opcoes, valor, aoMudar, children }) {
  return (
    <div className="exp-seg">
      {opcoes.map((o) => (
        <button key={o.v} type="button" className={valor === o.v ? 'ativo' : ''} onClick={() => aoMudar(o.v)}>{o.t}</button>
      ))}
      {children}
    </div>
  );
}

function Tile({ tom, Icone, n, rotulo, ativo, aoClicar }) {
  const zero = n === 0 || n === '0';
  return (
    <button type="button" className={`exp-tile ${tom}${zero ? ' zero' : ''}${ativo ? ' ativo' : ''}`} disabled={!aoClicar || zero} onClick={aoClicar}>
      <Icone size={16} /><b>{n}</b><span>{rotulo}</span>
    </button>
  );
}

function SeloLoja({ canal, size = 20 }) {
  return <span className="exp-loja-selo" data-canal={canal}><SeloPlataforma chave={canal} size={size} /></span>;
}

// ================================================================ Enviados
function AbaEnviados({ agora, indiceLojas }) {
  const hojeIso = diaIso(new Date(agora));
  const [dia, setDia] = useState(hojeIso);
  const [dados, setDados] = useState(null);
  const [lojaSel, setLojaSel] = useState(null);
  const [filtro, setFiltro] = useState('');
  const [erro, setErro] = useState('');
  useEffect(() => {
    setDados(null); setErro('');
    api.get(`${BASE}/expedicao/enviados?dia=${dia}`).then(setDados).catch((e) => setErro(mensagem(e)));
  }, [dia]);
  const itens = useMemo(() => (dados?.itens || [])
    .filter((i) => !lojaSel || i.origem_integracao_id === lojaSel)
    .filter((i) => !filtro || (filtro === 'fora' ? i.no_prazo === false : filtro === 'semconf' ? !i.conferido_em : i.no_prazo === true)), [dados, lojaSel, filtro]);
  const tabela = useTabela(itens, { colunas: { saiu: (i) => i.saiu_em }, colunaPadrao: null, prefixo: 'exp-env' });

  const soma = (k) => (dados?.por_loja || []).reduce((s, l) => s + (l[k] || 0), 0);
  const noPrazo = soma('no_prazo');
  const fora = soma('fora_do_prazo');
  const semConf = soma('sem_conferencia');
  const comPrazo = noPrazo + fora;
  const porHora = dados?.por_hora || [];
  const maxHora = Math.max(1, ...porHora);
  const pico = porHora.indexOf(Math.max(...porHora, 0));
  const ini = Math.min(7, ...porHora.map((n, h) => (n ? h : 24)));
  const fim = Math.max(20, ...porHora.map((n, h) => (n ? h : 0)));
  const horas = porHora.map((n, h) => ({ n, h })).filter((x) => x.h >= ini && x.h <= fim);
  const escolher = (f) => { setFiltro(filtro === f ? '' : f); document.getElementById('exp-env-lista')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

  let frase = null;
  if (dados) {
    if (dados.total === 0) frase = <>Nenhuma saída registrada pelas plataformas neste dia.</>;
    else if (fora > 0) frase = <><b className="exp-txt-atraso">{plural(fora, 'pedido saiu', 'pedidos saíram')} depois do prazo</b> da plataforma. Isso pesa na reputação.</>;
    else frase = <>Tudo o que tinha prazo saiu dentro do prazo.{semConf > 0 && <> Mas <b>{plural(semConf, 'pedido saiu', 'pedidos saíram')} sem conferência</b>.</>}</>;
  }

  return (
    <>
      <div className="exp-topo-aba">
        <Segmentos opcoes={[{ v: hojeIso, t: 'Hoje' }, { v: somarDias(hojeIso, -1), t: 'Ontem' }]} valor={dia} aoMudar={setDia}>
          <DateInput value={dia} onChange={(e) => e.target.value && setDia(e.target.value)} />
        </Segmentos>
      </div>
      {erro && <p className="erro-inline">{erro}</p>}
      {!dados && !erro && <Skeleton height={220} />}
      {dados && (
        <>
          <section className="exp-painel exp-painel-2">
            <div className="exp-painel-main">
              <span className="exp-painel-data">{diaLongo(dia)}{dia === hojeIso ? ` · até agora ${hora(agora)}` : ''}</span>
              <h2><b>{dados.total}</b> {dados.total === 1 ? 'pedido enviado' : 'pedidos enviados'}</h2>
              <p className="exp-painel-frase">{frase}</p>
              {comPrazo > 0 && (
                <div className="exp-progresso">
                  <div className="exp-progresso-barra"><i style={{ width: `${(noPrazo / comPrazo) * 100}%` }} /></div>
                  <span><b>{pctBr(noPrazo, comPrazo)}</b> no prazo{dados.total > 0 && pico >= 0 && porHora[pico] > 0 ? <> · pico às <b>{String(pico).padStart(2, '0')}h</b> ({porHora[pico]})</> : ''}</span>
                </div>
              )}
            </div>
            <div className="exp-painel-tiles exp-tiles-3">
              <Tile tom="exp-tom-ok" Icone={CheckCircle2} n={noPrazo} rotulo="No prazo" ativo={filtro === 'ok'} aoClicar={() => escolher('ok')} />
              <Tile tom="exp-tom-atraso" Icone={AlertTriangle} n={fora} rotulo="Fora do prazo" ativo={filtro === 'fora'} aoClicar={() => escolher('fora')} />
              <Tile tom="exp-tom-hoje" Icone={PackageX} n={semConf} rotulo="Sem conferência" ativo={filtro === 'semconf'} aoClicar={() => escolher('semconf')} />
            </div>
          </section>

          <section className="exp-bloco">
            <header className="exp-bloco-cab">
              <div><h2>Por loja</h2><p>Clique numa loja para ver só os pedidos dela.</p></div>
            </header>
            <div className="exp-cards">
              {dados.por_loja.map((l) => {
                const cp = l.no_prazo + l.fora_do_prazo;
                return (
                  <button
                    key={l.integracao_id} type="button"
                    className={`exp-card${lojaSel === l.integracao_id ? ' ativo' : ''}${l.total === 0 ? ' vazio' : ''}`}
                    onClick={() => setLojaSel(lojaSel === l.integracao_id ? null : l.integracao_id)}
                  >
                    <span className="exp-card-cab"><SeloLoja canal={l.canal} size={18} /> <strong>{loja(l.loja, l.canal)}</strong></span>
                    <span className="exp-card-num"><b>{l.total}</b> enviados</span>
                    <span className="exp-barra-sit">
                      {l.no_prazo > 0 && <i className="exp-tom-ok" style={{ width: `${(l.no_prazo / l.total) * 100}%` }} />}
                      {l.fora_do_prazo > 0 && <i className="exp-tom-atraso" style={{ width: `${(l.fora_do_prazo / l.total) * 100}%` }} />}
                      {l.total - cp > 0 && <i className="exp-tom-neutro" style={{ width: `${((l.total - cp) / l.total) * 100}%` }} />}
                    </span>
                    <span className="exp-card-linhas">
                      <span><em>No prazo</em><b className={cp ? { 'exp-tom-ok': 'exp-txt-ok', 'exp-tom-hoje': 'exp-txt-hoje', 'exp-tom-atraso': 'exp-txt-atraso' }[tomPct(l.no_prazo, cp)] : ''}>{cp ? pctBr(l.no_prazo, cp) : '—'}</b></span>
                      <span><em>Coleta</em><b>{l.passagem ? `${l.passagem.primeira}${l.passagem.ultima !== l.passagem.primeira ? `–${l.passagem.ultima}` : ''}` : 'sem bipe'}</b></span>
                      {l.janela_prevista?.de && <span><em>Janela</em><b>{l.janela_prevista.de}–{l.janela_prevista.ate}</b></span>}
                    </span>
                    {(l.sem_conferencia > 0 || l.alerta_almoco) && (
                      <span className="exp-card-avisos">
                        {l.sem_conferencia > 0 && <span className="exp-aviso-chip exp-tom-hoje"><PackageX size={11} /> {l.sem_conferencia} sem conferência</span>}
                        {l.alerta_almoco && <span className="exp-aviso-chip exp-tom-atraso"><Utensils size={11} /> coleta no almoço</span>}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          <section className="exp-bloco">
            <header className="exp-bloco-cab">
              <div><h2>Saída por hora</h2><p>Quantos pedidos a plataforma registrou como enviados em cada hora.</p></div>
              <div className="exp-legenda"><span><i className="lg-passou" /> Enviados</span><span><i className="lg-almoco" /> Almoço</span></div>
            </header>
            <div className="exp-colunas" style={{ '--n': horas.length }}>
              {horas.map(({ n, h }) => (
                <div key={h} className={`exp-col${h === 12 ? ' almoco' : ''}${h === pico && n > 0 ? ' pico' : ''}`} title={`${String(h).padStart(2, '0')}h: ${n}`}>
                  <span className="exp-col-area"><span className="exp-col-barra" style={{ height: `${(n / maxHora) * 100}%` }}>{n > 0 && <b>{n}</b>}</span></span>
                  <small>{String(h).padStart(2, '0')}h</small>
                </div>
              ))}
            </div>
          </section>

          <section className="exp-bloco" id="exp-env-lista">
            <header className="exp-bloco-cab">
              <div><h2>Pedidos enviados</h2><p>Na ordem em que saíram. ≈ = hora aproximada (a plataforma disse “enviado” sem dizer a hora).</p></div>
              {(lojaSel || filtro) && (
                <button type="button" className="exp-fil ativo" onClick={() => { setLojaSel(null); setFiltro(''); }}>Tirar filtros <XCircle size={13} /></button>
              )}
            </header>
            {itens.length === 0 && <EstadoVazio Icone={Truck} titulo="Nenhum envio aqui" descricao="A plataforma não registrou saída neste dia, ou o filtro não achou nada." />}
            {itens.length > 0 && (
              <>
                <Paginacao {...tabela} posicao="topo" />
                <div className="tabela-rolagem">
                  <table className="tabela-nota exp-tabela">
                    <thead><tr><th>Saiu às</th><th>Pedido</th><th>Loja</th><th>Conferido</th><th>Prazo</th><th>Situação</th><th>Rastreio</th></tr></thead>
                    <tbody>
                      {tabela.itensPagina.map((i) => {
                        const tom = i.no_prazo === true ? 'exp-tom-ok' : i.no_prazo === false ? 'exp-tom-atraso' : 'exp-tom-neutro';
                        return (
                          <tr key={i.pedido_id} className={`exp-linha ${tom}`}>
                            <td title={FONTE[i.fonte]}><strong className="exp-hora-grande">{hora(i.saiu_em)}{i.fonte === 'detectado' && <span className="ink-faint"> ≈</span>}</strong></td>
                            <td><span className="mono exp-pedido">{i.origem_pedido_id || i.numero}</span>{i.modalidade && <span className="exp-tag">{MODALIDADE[i.modalidade]}</span>}</td>
                            <td><CanalMarketplace registro={{ origem_marketplace: i.canal, origem_integracao_id: i.origem_integracao_id }} indiceLojas={indiceLojas} /></td>
                            <td>{i.conferido_em ? <span className="exp-ok"><CheckCircle2 size={13} /> {hora(i.conferido_em)}</span> : <span className="exp-aviso-chip exp-tom-hoje">sem conferência</span>}</td>
                            <td>{i.despachar_ate ? quando(i.despachar_ate, agora) : <span className="ink-faint">—</span>}</td>
                            <td><span className={`exp-pilula ${tom}`}>{i.no_prazo === true ? 'no prazo' : i.no_prazo === false ? 'fora do prazo' : 'sem prazo'}</span></td>
                            <td className="mono">{i.rastreio || <span className="ink-faint">—</span>}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Paginacao {...tabela} posicao="rodape" />
              </>
            )}
          </section>
        </>
      )}
    </>
  );
}

// ================================================================ Coletas
const SIT_COLETA = {
  na_janela: { t: 'Na janela', c: 'exp-tom-ok' },
  depois: { t: 'Depois da janela', c: 'exp-tom-hoje' },
  antes: { t: 'Antes da janela', c: 'exp-tom-hoje' },
  nao_passou: { t: 'Não passou', c: 'exp-tom-atraso' },
  aguardando: { t: 'Aguardando', c: 'exp-tom-neutro' },
  sem_janela: { t: 'Passou', c: 'exp-tom-ok' },
};
const mediana = (xs) => { if (!xs.length) return null; const o = [...xs].sort((a, b) => a - b); const m = Math.floor(o.length / 2); return o.length % 2 ? o[m] : Math.round((o[m - 1] + o[m]) / 2); };
const hhmmDe = (min) => (min == null ? null : `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`);

function AbaColetas() {
  const [dias, setDias] = useState(14);
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState('');
  const [verDias, setVerDias] = useState(false);
  useEffect(() => {
    setDados(null);
    api.get(`${BASE}/expedicao/coletas?dias=${dias}`).then(setDados).catch((e) => setErro(mensagem(e)));
  }, [dias]);
  const linhas = dados?.linhas || [];
  const conta = (f) => linhas.filter(f).length;
  const na = conta((l) => l.situacao === 'na_janela' || l.situacao === 'sem_janela');
  const foraJ = conta((l) => l.situacao === 'antes' || l.situacao === 'depois');
  const nao = conta((l) => l.situacao === 'nao_passou');
  const almoco = conta((l) => l.alerta_almoco);
  const lojasCol = useMemo(() => {
    const m = new Map();
    for (const l of linhas) {
      if (!m.has(l.integracao_id)) m.set(l.integracao_id, { id: l.integracao_id, loja: l.loja, canal: l.canal, janela: null, dias: [] });
      const g = m.get(l.integracao_id);
      g.dias.push(l);
      if (!g.janela && l.janela?.de) g.janela = l.janela;
    }
    return [...m.values()].map((g) => {
      const mins = g.dias.filter((d) => d.passou).map((d) => minDe(d.passou));
      return { ...g, tipico: hhmmDe(mediana(mins)), passou: mins.length, nao: g.dias.filter((d) => d.situacao === 'nao_passou').length, almoco: g.dias.filter((d) => d.alerta_almoco).length };
    });
  }, [linhas]);

  return (
    <>
      <div className="exp-topo-aba">
        <Segmentos opcoes={[7, 14, 30].map((n) => ({ v: n, t: `${n} dias` }))} valor={dias} aoMudar={setDias} />
      </div>
      {erro && <p className="erro-inline">{erro}</p>}
      {!dados && !erro && <Skeleton height={220} />}
      {dados && (
        <>
          <section className="exp-painel exp-painel-2">
            <div className="exp-painel-main">
              <span className="exp-painel-data">Coletas dos últimos {dias} dias · almoço 12:00–13:15</span>
              <h2><b>{linhas.length - nao - conta((l) => l.situacao === 'aguardando')}</b> passagens da transportadora</h2>
              <p className="exp-painel-frase">
                {nao > 0 ? <><b className="exp-txt-atraso">Em {plural(nao, 'dia', 'dias')} a coleta não passou</b> quando devia.</> : <>A coleta passou em todos os dias em que devia passar.</>}
                {almoco > 0 && <> <b>{plural(almoco, 'vez', 'vezes')}</b> caiu no horário de almoço.</>}
              </p>
            </div>
            <div className="exp-painel-tiles">
              <Tile tom="exp-tom-ok" Icone={CheckCircle2} n={na} rotulo="No horário" />
              <Tile tom="exp-tom-hoje" Icone={Clock} n={foraJ} rotulo="Fora da janela" />
              <Tile tom="exp-tom-atraso" Icone={XCircle} n={nao} rotulo="Não passou" />
              <Tile tom="exp-tom-neutro" Icone={Utensils} n={almoco} rotulo="No almoço" />
            </div>
          </section>

          <section className="exp-bloco">
            <header className="exp-bloco-cab">
              <div>
                <h2>Que horas a coleta passa</h2>
                <p>Cada bolinha é um dia: a hora do primeiro bipe da transportadora. A faixa tracejada é a janela que a plataforma divulga (só o Mercado Livre divulga).</p>
              </div>
              <div className="exp-legenda">
                <span><i className="lg-ponto exp-tom-ok" /> No horário</span>
                <span><i className="lg-ponto exp-tom-hoje" /> Fora da janela</span>
                <span><i className="lg-coleta" /> Janela</span>
                <span><i className="lg-almoco" /> Almoço</span>
              </div>
            </header>
            {lojasCol.length === 0 && <EstadoVazio Icone={Truck} titulo="Sem coletas registradas" descricao="Assim que as plataformas registrarem as saídas, o histórico aparece aqui." />}
            {lojasCol.length > 0 && (
              <div className="exp-quadro">
                <div className="exp-quadro-eixo">
                  <span className="exp-quadro-eixo-vazio" />
                  <div className="exp-eixo">
                    {[8, 10, 12, 14, 16, 18, 20, 22, 24].map((h) => <small key={h} style={{ left: `${pos(h * 60)}%` }}>{String(h % 24).padStart(2, '0')}h</small>)}
                  </div>
                </div>
                {lojasCol.map((g) => (
                  <div key={g.id} className="exp-quadro-linha" data-canal={g.canal}>
                    <div className="exp-loja-col exp-loja-col-fixa">
                      <SeloLoja canal={g.canal} />
                      <div className="exp-loja-txt">
                        <strong>{loja(g.loja, g.canal)}</strong>
                        <div className="exp-loja-num">{g.tipico ? <><b>{g.tipico}</b> costuma passar</> : <span className="ink-faint">sem passagem no período</span>}</div>
                        <small>
                          {g.janela?.de && <>janela {g.janela.de}–{g.janela.ate} · </>}passou em {g.passou} de {g.dias.length} dias
                          {g.nao > 0 && <> · <span className="exp-txt-atraso">{g.nao} não passou</span></>}
                          {g.almoco > 0 && <> · {g.almoco} no almoço</>}
                        </small>
                      </div>
                    </div>
                    <div className="exp-trilha exp-trilha-pontos">
                      <i className="exp-trilha-almoco" style={{ left: `${pos(720)}%`, width: `${pos(795) - pos(720)}%` }} />
                      {g.janela?.de && (
                        <span className="exp-faixa exp-faixa-coleta exp-faixa-fundo" title={`Janela da plataforma ${g.janela.de}–${g.janela.ate}`} style={{ left: `${pos(minDe(g.janela.de))}%`, width: `${pos(minDe(g.janela.ate)) - pos(minDe(g.janela.de))}%` }}>
                        </span>
                      )}
                      {g.tipico && <i className="exp-trilha-mediana" style={{ left: `${pos(minDe(g.tipico))}%` }} title={`Costuma passar ${g.tipico}`} />}
                      {g.dias.filter((d) => d.passou).map((d, n) => (
                        <i
                          key={d.dia}
                          className={`exp-ponto-dia ${SIT_COLETA[d.situacao]?.c}`}
                          style={{ left: `${pos(minDe(d.passou))}%`, top: `${14 + (n % 5) * 13}px` }}
                          title={`${DIAS_SEMANA[d.dia_semana]} ${diaBr(d.dia)}: passou ${d.passou}${d.ultimo_bipe && d.ultimo_bipe !== d.passou ? `–${d.ultimo_bipe}` : ''} · ${plural(d.pacotes, 'pacote')}`}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {linhas.length > 0 && (
            <section className="exp-bloco">
              <button type="button" className="exp-abrir" onClick={() => setVerDias(!verDias)}>
                <span><h2>Dia a dia</h2><p>{plural(linhas.length, 'registro', 'registros')} de coleta, do mais recente para o mais antigo.</p></span>
                <ChevronDown size={18} className={`exp-lote-seta${verDias ? ' virado' : ''}`} />
              </button>
              {verDias && (
                <div className="tabela-rolagem">
                  <table className="tabela-nota exp-tabela">
                    <thead><tr><th>Dia</th><th>Loja</th><th>Janela</th><th>Passou</th><th>Último bipe</th><th className="num">Pacotes</th><th>Situação</th></tr></thead>
                    <tbody>
                      {linhas.map((l) => (
                        <tr key={`${l.dia}-${l.integracao_id}`} className={`exp-linha ${SIT_COLETA[l.situacao]?.c}`}>
                          <td><strong>{DIAS_SEMANA[l.dia_semana]} {diaBr(l.dia)}</strong></td>
                          <td><span className="exp-loja-inline"><SeloPlataforma chave={l.canal} size={14} /> {loja(l.loja, l.canal)}</span></td>
                          <td>{l.janela?.de ? `${l.janela.de}–${l.janela.ate}` : <span className="ink-faint">—</span>}</td>
                          <td><strong className="exp-hora-grande">{l.passou || '—'}</strong>{l.alerta_almoco && <span className="exp-selo-almoco inline"><Utensils size={11} /> almoço</span>}</td>
                          <td>{l.ultimo_bipe || '—'}</td>
                          <td className="num">{l.pacotes || '—'}</td>
                          <td><span className={`exp-pilula ${SIT_COLETA[l.situacao]?.c}`}>{SIT_COLETA[l.situacao]?.t}</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}

// ================================================================ Indicadores
function AbaIndicadores() {
  const [dias, setDias] = useState(30);
  const [dados, setDados] = useState(null);
  const [erro, setErro] = useState('');
  useEffect(() => {
    setDados(null);
    api.get(`${BASE}/expedicao/indicadores?dias=${dias}`).then(setDados).catch((e) => setErro(mensagem(e)));
  }, [dias]);
  const ls = dados?.por_loja || [];
  const soma = (k) => ls.reduce((s, l) => s + (l[k] || 0), 0);
  const enviados = soma('enviados');
  const comPrazo = soma('com_prazo');
  const noPrazo = soma('no_prazo');
  const semConf = soma('sem_conferencia');
  const media = (k) => { const v = ls.filter((l) => l[k] != null); const n = v.reduce((s, l) => s + l.enviados, 0); return n ? Math.round(v.reduce((s, l) => s + l[k] * l.enviados, 0) / n) : null; };
  const ciclo = media('min_pago_enviado');
  const min = (m) => (m === null || m === undefined ? '—' : duracao(m));
  const mapa = dados?.mapa_entrada || [];
  const maxMapa = Math.max(1, ...mapa.flat());
  let pico = null;
  mapa.forEach((linha, d) => linha.forEach((n, h) => { if (!pico || n > pico.n) pico = { d, h, n }; }));
  const piorLoja = ls.filter((l) => l.com_prazo).sort((a, b) => a.no_prazo / a.com_prazo - b.no_prazo / b.com_prazo)[0];

  return (
    <>
      <div className="exp-topo-aba">
        <Segmentos opcoes={[7, 30, 90].map((n) => ({ v: n, t: `${n} dias` }))} valor={dias} aoMudar={setDias} />
      </div>
      {erro && <p className="erro-inline">{erro}</p>}
      {!dados && !erro && <Skeleton height={240} />}
      {dados && (
        <>
          <section className="exp-painel exp-painel-2">
            <div className="exp-painel-main">
              <span className="exp-painel-data">Últimos {dias} dias · {plural(enviados, 'pedido enviado', 'pedidos enviados')}</span>
              <h2><b>{pctBr(noPrazo, comPrazo)}</b> enviados no prazo</h2>
              <p className="exp-painel-frase">
                {!comPrazo ? 'Ainda sem envios com prazo da plataforma neste período.'
                  : piorLoja && piorLoja.no_prazo / piorLoja.com_prazo < 0.95
                    ? <>O ponto mais fraco é <b>{loja(piorLoja.loja, piorLoja.canal)}</b>, com {pctBr(piorLoja.no_prazo, piorLoja.com_prazo)} no prazo.</>
                    : <>Todas as lojas estão acima de 95% no prazo.</>}
              </p>
              {comPrazo > 0 && (
                <div className="exp-progresso">
                  <div className="exp-progresso-barra"><i style={{ width: `${(noPrazo / comPrazo) * 100}%` }} /></div>
                  <span><b>{noPrazo}</b> de <b>{comPrazo}</b> com prazo saíram a tempo</span>
                </div>
              )}
            </div>
            <div className="exp-painel-tiles exp-tiles-3">
              <Tile tom="exp-tom-neutro" Icone={Send} n={enviados} rotulo="Enviados" />
              <Tile tom="exp-tom-hoje" Icone={PackageX} n={semConf} rotulo="Sem conferência" />
              <Tile tom="exp-tom-neutro" Icone={Timer} n={min(ciclo)} rotulo="Pago → coletado (média)" />
            </div>
          </section>

          <section className="exp-bloco">
            <header className="exp-bloco-cab">
              <div><h2>Por loja</h2><p>Quanto sai no prazo e quanto tempo o pedido leva em cada etapa, em média.</p></div>
              <div className="exp-legenda">
                <span><i className="lg-ponto exp-tom-ok" /> 95% ou mais</span>
                <span><i className="lg-ponto exp-tom-hoje" /> 85% a 95%</span>
                <span><i className="lg-ponto exp-tom-atraso" /> abaixo de 85%</span>
              </div>
            </header>
            {ls.length === 0 && <EstadoVazio Icone={Gauge} titulo="Sem envios no período" descricao="Os indicadores aparecem quando as plataformas registrarem as saídas." />}
            <div className="exp-cards">
              {ls.map((l) => {
                const tom = tomPct(l.no_prazo, l.com_prazo);
                const p = l.com_prazo ? l.no_prazo / l.com_prazo : 0;
                const a = l.min_pago_conferido || 0;
                const b = l.min_conferido_enviado || 0;
                const tot = a + b;
                const mods = [['coleta', l.m_coleta], ['agência', l.m_agencia], ['Flex', l.m_flex], ['outro', l.m_outro]].filter(([, n]) => n);
                return (
                  <div key={l.origem_integracao_id} className="exp-card exp-card-ind">
                    <span className="exp-card-cab"><SeloLoja canal={l.canal} size={18} /> <strong>{loja(l.loja, l.canal)}</strong></span>
                    <div className="exp-anel-linha">
                      <span className={`exp-anel ${tom}`} style={{ '--p': `${p * 100}%` }}><b>{l.com_prazo ? pctBr(l.no_prazo, l.com_prazo) : '—'}</b></span>
                      <span className="exp-anel-txt"><b>no prazo</b><small>{l.no_prazo} de {l.com_prazo} com prazo</small><small>{plural(l.enviados, 'enviado', 'enviados')} no total</small></span>
                    </div>
                    <div className="exp-ciclo2">
                      <span className="exp-ciclo2-barra">
                        {tot > 0 ? <>
                          <i className="c1" style={{ width: `${(a / tot) * 100}%` }} />
                          <i className="c2" style={{ width: `${(b / tot) * 100}%` }} />
                        </> : <i className="c0" style={{ width: '100%' }} />}
                      </span>
                      <span className="exp-ciclo2-etapas">
                        <span><i className="c1" /> Pago → conferido <b>{min(l.min_pago_conferido)}</b></span>
                        <span><i className="c2" /> Conferido → coletado <b>{min(l.min_conferido_enviado)}</b></span>
                        <span className="total">Do pagamento à coleta <b>{min(l.min_pago_enviado)}</b></span>
                      </span>
                    </div>
                    <span className="exp-card-avisos">
                      {mods.map(([t, n]) => <span key={t} className="exp-tag">{n} {t}</span>)}
                      {l.sem_conferencia > 0 && <span className="exp-aviso-chip exp-tom-hoje"><PackageX size={11} /> {l.sem_conferencia} sem conferência</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="exp-bloco">
            <header className="exp-bloco-cab">
              <div>
                <h2>Quando os pedidos entram</h2>
                <p>Últimas {dados.semanas_mapa} semanas, pela hora do pagamento. Serve para escalar gente no pico.{pico && pico.n > 0 ? <> Pico: <b>{DIAS_SEMANA[pico.d]} às {String(pico.h).padStart(2, '0')}h</b> ({pico.n}).</> : ''}</p>
              </div>
              <div className="exp-escala"><small>menos</small><i /><i /><i /><i /><i /><small>mais</small></div>
            </header>
            <div className="exp-mapa">
              <span />
              {Array.from({ length: 24 }, (_, h) => <small key={h}>{h % 3 === 0 ? `${h}h` : ''}</small>)}
              {mapa.map((linha, d) => (
                [<small key={`d${d}`} className="exp-mapa-dia">{DIAS_SEMANA[d]}</small>,
                  ...linha.map((n, h) => (
                    <span key={`${d}-${h}`} className={`exp-mapa-cel${n / maxMapa > 0.55 ? ' forte' : ''}${pico && pico.d === d && pico.h === h && n > 0 ? ' pico' : ''}`} title={`${DIAS_SEMANA[d]} ${h}h: ${n}`} style={{ '--i': n / maxMapa }}>{n > 0 ? n : ''}</span>
                  ))]
              ))}
            </div>
          </section>
        </>
      )}
    </>
  );
}

// ================================================================ explicação
function ComoCalcula() {
  const [aberto, setAberto] = useState(false);
  return (
    <div className="card exp-como">
      <button type="button" className="exp-como-btn" onClick={() => setAberto(!aberto)}>
        <Search size={14} /> Como esta tela calcula <ChevronDown size={14} className={aberto ? 'virado' : ''} />
      </button>
      {aberto && (
        <ul>
          <li><b>Prazo</b>: o que a plataforma exige para o pacote sair. Mercado Livre: prazo de despacho do envio (o mesmo da reputação). Shopee: <i>ship by date</i>. TikTok: prazo da coleta (ou do envio; sem nenhum dos dois, o da etiqueta).</li>
          <li><b>Coleta passou</b>: o primeiro bipe da transportadora nos pacotes de coleta do dia (ML <i>date_shipped</i>, Shopee <i>pickup done</i>, TikTok <i>collection time</i>).</li>
          <li><b>Coleta prevista</b>: a janela que o Mercado Livre divulga para a conta. Sem janela, a mediana do horário real dos últimos 14 dias.</li>
          <li><b>Atrasado</b>: passou do prazo da plataforma e ela ainda não registrou a saída. <b>Vence hoje</b>: o prazo é hoje. Pedido que a plataforma não informou fica em <b>sem prazo</b>. O sistema não chuta.</li>
          <li><b>Conferido</b>: a hora em que a caixa foi bipada na Conferência.</li>
          <li>As plataformas são relidas a cada 5 minutos. O botão “Atualizar das plataformas” relê na hora. Pedidos do Full ficam de fora: quem despacha é a plataforma.</li>
        </ul>
      )}
    </div>
  );
}
