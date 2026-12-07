// Estado (UF) de destino dos pedidos de marketplace — 07/12/2026.
//
// Por que existe: o Painel ao vivo mostrava "estado lido em 2 de 104
// pedidos". Conferido na produção, pedido a pedido:
//   · Mercado Livre: o estado vinha em 100% dos envios, mas no formato novo
//     (envio.destination.shipping_address) e o painel lia o antigo — corrigido
//     na leitura (lib/painelAoVivo.js), sem chamada nova.
//   · Shopee: o get_order_detail devolve o recipient_address inteiro como
//     "****" (estado e CEP inclusive). Este arquivo busca o estado à parte,
//     UMA vez por pedido, e guarda SÓ A SIGLA em pedido_envio.bruto.destino_hub
//     (nada de nome, rua ou telefone: o Hub não precisa e a LGPD agradece).
//   · Shein: a região/CEP só vem quando a logística não é a da Shein; quando
//     vier, vai para o bruto (destinoShein).
//
// Sem tabela nova e sem coluna nova (REGRA 4 não acionada): destino_hub mora
// no JSON que já existe, e gravarEnvio (expedicaoSync.js) o preserva.

const pool = require('../db/pool');
const shopee = require('./marketplaces/shopee');
const { normalizarUF, ufPorCep } = require('./painelAoVivo');

const MASCARA = /^\*+$/;
const LOTE_NOTA = 100;          // pedidos por ciclo no caminho da NF-e
const LOTE_ETIQUETA = 40;       // chamadas avulsas por ciclo no caminho da etiqueta
const MAX_TENTATIVAS = 6;       // depois disso o pedido desiste (fica "sem estado")
const ESPERA_MIN = 20;          // minutos entre uma tentativa e outra

const chavesEstado = /^(state|state_code|province|province_name|uf|estado|region_state)$/i;
const chavesCep = /^(postcode|post_code|zipcode|zip_code|zip|postal_code|cep)$/i;
const chavesTexto = /(full_address|address|endereco|detailed_address)$/i;

// Procura um estado num objeto de resposta, em três passadas: campo de
// estado escrito, depois CEP, depois o texto do endereço (CEP ou nome do
// estado dentro dele). Valor mascarado nunca vale.
function extrairUF(obj) {
  const valores = { estado: [], cep: [], texto: [] };
  const visitar = (o, prof) => {
    if (!o || typeof o !== 'object' || prof > 6) return;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') { visitar(v, prof + 1); continue; }
      if (v === null || v === undefined || v === '') continue;
      const texto = String(v).trim();
      if (!texto || MASCARA.test(texto)) continue;
      if (chavesEstado.test(k)) valores.estado.push(texto);
      else if (chavesCep.test(k)) valores.cep.push(texto);
      else if (chavesTexto.test(k)) valores.texto.push(texto);
    }
  };
  visitar(obj, 0);
  for (const v of valores.estado) { const uf = normalizarUF(v); if (uf) return uf; }
  for (const v of valores.cep) { const uf = ufPorCep(v); if (uf) return uf; }
  for (const v of valores.texto) {
    const cep = v.match(/\b(\d{5})-?(\d{3})\b/);
    const uf = (cep && ufPorCep(cep[1] + cep[2])) || ufNoTexto(v);
    if (uf) return uf;
  }
  return null;
}

// "..., Goiânia - GO, 74000-000" ou "..., Rio de Janeiro, Magé": sigla no fim
// de um trecho, ou o nome do estado.
function ufNoTexto(texto) {
  const sigla = texto.match(/(?:^|[\s,/-])([A-Z]{2})(?:\s*[,-]|\s*$)/g);
  if (sigla) {
    for (const s of sigla.reverse()) {
      const uf = normalizarUF(s.replace(/[^A-Z]/g, ''));
      if (uf) return uf;
    }
  }
  return normalizarUF(texto);
}

// Só a parte do comprador: a etiqueta também traz o REMETENTE (o depósito em
// Goiânia), que não pode virar estado de destino.
function parteDoComprador(resposta) {
  if (!resposta || typeof resposta !== 'object') return null;
  const achados = [];
  const visitar = (o, prof) => {
    if (!o || typeof o !== 'object' || prof > 4) return;
    for (const [k, v] of Object.entries(o)) {
      if (!v || typeof v !== 'object') continue;
      if (/(recipient|buyer|receiver|consignee|invoice_detail|address_breakdown)/i.test(k)
        && !/(sender|seller|pickup|return)/i.test(k)) achados.push(v);
      else visitar(v, prof + 1);
    }
  };
  visitar(resposta, 0);
  return achados.length ? achados : null;
}

// Shein: o que guardar do detalhe do pedido (estado, cidade e CEP).
function destinoShein(d) {
  if (!d) return {};
  const fontes = [d.receiveMsg, d.receiveInfo, d.receiverInfo, d.addressInfo, d.shippingAddress].filter((x) => x && typeof x === 'object');
  const state = fontes.map((f) => f.province ?? f.state ?? f.provinceName ?? null).find((v) => v && !MASCARA.test(String(v))) || null;
  const zipcode = fontes.map((f) => f.zipCode ?? f.zipcode ?? f.postCode ?? f.postcode ?? f.postalCode ?? null).find((v) => v && !MASCARA.test(String(v))) || null;
  const city = fontes.map((f) => f.city ?? null).find(Boolean) || null;
  if (!state && !zipcode) return {};
  return { recipient_address: { state, city, zipcode } };
}

async function gravarDestino(pedidoId, destino) {
  await pool.query(
    `UPDATE pedido_envio
        SET bruto = COALESCE(bruto, '{}'::jsonb) || jsonb_build_object('destino_hub', $2::jsonb)
      WHERE pedido_id = $1`,
    [pedidoId, JSON.stringify(destino)],
  );
}

// Pedidos Shopee dos últimos dias sem estado legível e sem destino_hub
// resolvido. Respeita o intervalo entre tentativas.
async function candidatosShopee(integracaoId) {
  const { rows } = await pool.query(
    `SELECT p.id, p.origem_pedido_id AS sn,
            pe.bruto #>> '{package_list,0,package_number}' AS pacote,
            COALESCE((pe.bruto #>> '{destino_hub,tentativas}')::int, 0) AS tentativas
       FROM pedidos_venda p
       JOIN pedido_envio pe ON pe.pedido_id = p.id
      WHERE p.origem_integracao_id = $1
        AND p.origem_pedido_id IS NOT NULL
        AND p.data_pedido >= CURRENT_DATE - 3
        AND p.situacao <> 'cancelado' AND p.cancelado_em IS NULL
        AND pe.bruto IS NOT NULL
        AND COALESCE(pe.bruto #>> '{recipient_address,state}', '****') ~ '^\\*+$|^$'
        AND (pe.bruto #>> '{destino_hub,uf}') IS NULL
        AND COALESCE((pe.bruto #>> '{destino_hub,tentativas}')::int, 0) < $2
        AND COALESCE((pe.bruto #>> '{destino_hub,tentado_em}')::timestamptz, 'epoch') < now() - make_interval(mins => $3)
      ORDER BY p.data_pedido DESC, p.id DESC
      LIMIT $4`,
    [integracaoId, MAX_TENTATIVAS, ESPERA_MIN, LOTE_NOTA],
  );
  return rows;
}

async function enriquecerDestinoShopee(integracao) {
  const pedidos = await candidatosShopee(integracao.id);
  if (!pedidos.length) return { candidatos: 0, achados: 0 };
  const credenciais = {
    partnerId: integracao.client_id, partnerKey: integracao.client_secret,
    accessToken: integracao.access_token, shopId: integracao.conta_externa_id,
  };
  const agora = new Date().toISOString();
  const resolvido = new Map();     // id -> { uf, fonte }
  const erros = {};

  // 1) NF-e do comprador, em lote.
  try {
    const lista = await shopee.buscarDadosNotaComprador(credenciais, pedidos.map((p) => p.sn));
    const porSn = new Map(lista.map((x) => [String(x.order_sn), x]));
    for (const p of pedidos) {
      const info = porSn.get(String(p.sn));
      const uf = info ? extrairUF(parteDoComprador(info) || info.invoice_detail || {}) : null;
      if (uf) resolvido.set(p.id, { uf, fonte: 'shopee_nota' });
    }
    if (!resolvido.size && lista.length) erros.nota = `sem estado na resposta (campos: ${Object.keys(lista[0] || {}).join(',').slice(0, 160)})`;
  } catch (err) {
    erros.nota = String(err.message).slice(0, 200);
  }

  // 2) Dados da etiqueta, um a um, para o que sobrou.
  let chamadas = 0;
  for (const p of pedidos) {
    if (resolvido.has(p.id) || chamadas >= LOTE_ETIQUETA) continue;
    chamadas += 1;
    try {
      const resp = await shopee.buscarDadosEtiqueta(credenciais, p.sn, p.pacote);
      const uf = extrairUF(parteDoComprador(resp) || {});
      if (uf) resolvido.set(p.id, { uf, fonte: 'shopee_etiqueta' });
      else if (!erros.etiqueta) erros.etiqueta = `sem estado na resposta (campos: ${Object.keys(resp || {}).join(',').slice(0, 160)})`;
    } catch (err) {
      if (!erros.etiqueta) erros.etiqueta = String(err.message).slice(0, 200);
      // Permissão negada vale para todos: não insiste neste ciclo.
      if (err.status === 403 || /permission|no_permission|access/i.test(err.message)) break;
    }
  }

  for (const p of pedidos) {
    const r = resolvido.get(p.id);
    if (r) await gravarDestino(p.id, { uf: r.uf, fonte: r.fonte, em: agora });
    else {
      await gravarDestino(p.id, {
        uf: null, tentativas: p.tentativas + 1, tentado_em: agora,
        erro: [erros.nota && `nota: ${erros.nota}`, erros.etiqueta && `etiqueta: ${erros.etiqueta}`].filter(Boolean).join(' | ') || 'sem estado',
      });
    }
  }
  return { candidatos: pedidos.length, achados: resolvido.size, ...(Object.keys(erros).length ? { erros } : {}) };
}

module.exports = { extrairUF, parteDoComprador, destinoShein, enriquecerDestinoShopee };
