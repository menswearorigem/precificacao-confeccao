// Cliente da API da Shopee (Open Platform v2) — autorização de loja, busca
// de pedidos, conciliação financeira (escrow), cancelamentos, devoluções,
// Publicidade (Shopee Ads) e desempenho da loja.
// Documentação: https://open.shopee.com
//
// Diferente do Mercado Livre, toda chamada precisa ser assinada com HMAC-SHA256
// usando a Partner Key. O vendedor cria um app em Open Platform, e o Partner
// ID/Key vêm de lá; a autorização da loja específica é feita depois, pela
// tela de confirmação da própria Shopee.
//
// Duas particularidades da Shopee que moldam quase tudo aqui:
//
// 1. A LISTAGEM de pedidos aceita no máximo 15 dias por chamada (time_to -
//    time_from). Qualquer janela maior que isso precisa ser quebrada em
//    pedaços — ver `listarOrderSns`.
// 2. O valor que o vendedor de fato recebe NÃO está no pedido: está na
//    conciliação financeira (escrow). É o `escrow_amount`, e é ele que
//    permite calcular a lucratividade real (mesmo papel que o
//    net_received_amount do pagamento tem no Mercado Livre).

const { melhorFoto } = require('../fotoMarketplace');

const crypto = require('crypto');

const HOST = 'https://partner.shopeemobile.com';

// Teto por chamada da listagem de pedidos da Shopee (documentado): a janela
// entre time_from e time_to não pode passar de 15 dias.
const JANELA_MAXIMA_DIAS = 15;
const JANELA_MAXIMA_SEGUNDOS = JANELA_MAXIMA_DIAS * 24 * 60 * 60;

// Status de pedido da Shopee. UNPAID é pedido ainda não pago (não é venda);
// CANCELLED é tratado à parte (sincronizarCancelamentos). O resto é venda
// de verdade e entra normalmente.
const STATUS_NAO_IMPORTAVEIS = new Set(['UNPAID', 'CANCELLED']);

function assinar(partnerKey, baseString) {
  return crypto.createHmac('sha256', partnerKey).update(baseString).digest('hex');
}

function erroComStatus(mensagem, status, codigo) {
  const err = new Error(mensagem);
  err.status = status;
  err.codigoShopee = codigo || null;
  return err;
}

// Lê a resposta como texto primeiro (nunca direto res.json()): quando a
// Shopee devolve HTML de erro de gateway, res.json() estoura um
// "Unexpected token <" que não diz nada sobre o que aconteceu de verdade.
// Inteiros de 16 dígitos ou mais viram TEXTO antes do JSON.parse (20/10/2026).
//
// O `transaction_id` da carteira da Shopee tem 18 dígitos e o JavaScript só
// representa inteiro exato até 9.007.199.254.740.991 (16 dígitos). Passando
// disso, o número é ARREDONDADO: todo id gravado no Hub terminava em "0"
// (conferido: 13.035 de 13.035 na loja SH origem). Dois lançamentos com id
// parecido podiam virar o mesmo id e um deles sumia em silêncio. Valor em
// dinheiro nunca tem 16 dígitos inteiros, então só ids são afetados — e quem
// faz Number() em cima deles continua funcionando.
function parseJsonSemPerderDigitos(texto) {
  return JSON.parse(texto.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
}

async function lerRespostaJson(res, path) {
  const texto = await res.text();
  try {
    return parseJsonSemPerderDigitos(texto);
  } catch {
    throw erroComStatus(
      `Resposta inesperada da Shopee em ${path} (${res.status}): ${texto.slice(0, 300)}`,
      res.status
    );
  }
}

function conferirErro(data, res, path) {
  // A Shopee sinaliza erro no corpo (campo `error` preenchido), mesmo com
  // HTTP 200. Campo vazio ("") significa sucesso.
  if (!res.ok || (data.error && String(data.error).length > 0)) {
    throw erroComStatus(
      data.message || `Erro na API da Shopee (${res.status}) em ${path}: ${data.error || 'sem detalhe'}`,
      res.status,
      data.error || null
    );
  }
  return data;
}

function buildAuthorizeUrl({ partnerId, partnerKey, redirectUri }) {
  const path = '/api/v2/shop/auth_partner';
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = assinar(partnerKey, `${partnerId}${path}${timestamp}`);
  const params = new URLSearchParams({
    partner_id: String(partnerId),
    timestamp: String(timestamp),
    sign,
    redirect: redirectUri,
  });
  return `${HOST}${path}?${params.toString()}`;
}

async function chamarPublico(path, { partnerId, partnerKey, body }) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = assinar(partnerKey, `${partnerId}${path}${timestamp}`);
  const params = new URLSearchParams({ partner_id: String(partnerId), timestamp: String(timestamp), sign });
  const res = await fetch(`${HOST}${path}?${params.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await lerRespostaJson(res, path);
  return conferirErro(data, res, path);
}

// Chamada autenticada na loja. Erro 5xx é tentado de novo (a Shopee derruba
// chamada com alguma frequência em horário de pico); erro de negócio
// (error_param, error_auth...) sobe na hora, porque repetir não resolve.
async function chamarDaLoja(path, { partnerId, partnerKey, accessToken, shopId, query, method = 'GET', body }) {
  let ultimoErro = null;
  for (let tentativa = 0; tentativa < 3; tentativa += 1) {
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = assinar(partnerKey, `${partnerId}${path}${timestamp}${accessToken}${shopId}`);
    const params = new URLSearchParams({
      partner_id: String(partnerId),
      timestamp: String(timestamp),
      sign,
      shop_id: String(shopId),
      access_token: accessToken,
      ...(query || {}),
    });
    const opcoes = { method };
    if (body !== undefined) {
      opcoes.headers = { 'Content-Type': 'application/json' };
      opcoes.body = JSON.stringify(body);
    }
    const res = await fetch(`${HOST}${path}?${params.toString()}`, opcoes);
    const data = await lerRespostaJson(res, path);
    if (res.status >= 500 && tentativa < 2) {
      ultimoErro = erroComStatus(`Erro ${res.status} na API da Shopee em ${path}`, res.status);
      await new Promise((r) => setTimeout(r, 2000 * (tentativa + 1)));
      continue;
    }
    return conferirErro(data, res, path);
  }
  throw ultimoErro;
}

function trocarCodigoPorToken({ partnerId, partnerKey, code, shopId }) {
  return chamarPublico('/api/v2/auth/token/get', {
    partnerId,
    partnerKey,
    body: { code, shop_id: Number(shopId), partner_id: Number(partnerId) },
  });
}

function renovarToken({ partnerId, partnerKey, refreshToken, shopId }) {
  return chamarPublico('/api/v2/auth/access_token/get', {
    partnerId,
    partnerKey,
    body: { refresh_token: refreshToken, shop_id: Number(shopId), partner_id: Number(partnerId) },
  });
}

async function buscarInfoLoja(credenciais) {
  const data = await chamarDaLoja('/api/v2/shop/get_shop_info', credenciais);
  return {
    shopId: String(credenciais.shopId),
    nome: data.shop_name || data.response?.shop_name || null,
    regiao: data.region || data.response?.region || null,
    statusLoja: data.status || data.response?.status || null,
  };
}

// A Shopee grava tudo em unix UTC. Um pedido feito às 22h no Brasil é 01h do
// dia seguinte em UTC — sem converter pro fuso de Brasília antes de cortar a
// data, esse pedido apareceria no relatório como do dia errado (mesmo
// tratamento já usado na TikTok Shop).
function dataPedidoBrasil(timestampSegundos) {
  const data = new Date(timestampSegundos * 1000 - 3 * 60 * 60 * 1000);
  return data.toISOString().slice(0, 10);
}

// Quebra a janela pedida em pedaços de no máximo 15 dias (teto da API) e
// devolve os order_sn de todos eles. `status` vazio traz TODOS os status —
// é o que queremos no dia a dia: o código antigo pedia só READY_TO_SHIP e,
// por isso, perdia todo pedido que já tinha avançado pra PROCESSED/SHIPPED/
// COMPLETED antes do ciclo alcançá-lo (na prática, quase tudo que é
// despachado rápido nunca era importado).
async function listarOrderSns({ partnerId, partnerKey, accessToken, shopId, desdeUnix, ateUnix, status }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const fim = ateUnix || Math.floor(Date.now() / 1000);
  const encontrados = new Map(); // order_sn -> status
  let inicioJanela = desdeUnix;

  while (inicioJanela < fim) {
    const fimJanela = Math.min(inicioJanela + JANELA_MAXIMA_SEGUNDOS, fim);
    let cursor = '';
    for (let pagina = 0; pagina < 50; pagina += 1) {
      const query = {
        time_range_field: 'create_time',
        time_from: String(inicioJanela),
        time_to: String(fimJanela),
        page_size: '100',
        cursor,
        response_optional_fields: 'order_status',
      };
      if (status) query.order_status = status;
      const data = await chamarDaLoja('/api/v2/order/get_order_list', { ...credenciais, query });
      const lista = data.response?.order_list || [];
      for (const o of lista) {
        if (o.order_sn) encontrados.set(o.order_sn, o.order_status || null);
      }
      if (!data.response?.more) break;
      cursor = data.response.next_cursor || '';
      if (!cursor) break;
    }
    inicioJanela = fimJanela;
  }
  return encontrados;
}

const CAMPOS_DETALHE_PEDIDO = [
  'buyer_username',
  'item_list',
  'total_amount',
  'payment_method',
  'pay_time',
  'estimated_shipping_fee',
  'actual_shipping_fee',
  'actual_shipping_fee_confirmed',
  'shipping_carrier',
  'cancel_reason',
  'buyer_cancel_reason',
  'cancel_by',
  'note',
].join(',');

async function buscarDetalhesPedidos(credenciais, orderSns) {
  const detalhes = [];
  for (let i = 0; i < orderSns.length; i += 50) {
    const lote = orderSns.slice(i, i + 50);
    if (lote.length === 0) continue;
    const data = await chamarDaLoja('/api/v2/order/get_order_detail', {
      ...credenciais,
      query: { order_sn_list: lote.join(','), response_optional_fields: CAMPOS_DETALHE_PEDIDO },
    });
    detalhes.push(...(data.response?.order_list || []));
  }
  return detalhes;
}

// ---------- Expedição (28/09/2026) ----------
// O detalhe do pedido com os campos de envio: `ship_by_date` (até quando a
// Shopee exige o envio — é o prazo do "Late Shipment Rate"), `pickup_done_time`
// (a hora em que a transportadora pegou o pacote; 0 enquanto não pegou),
// `order_status` e o pacote. Lote de 50, como o resto do arquivo.
const CAMPOS_ENVIO_PEDIDO = [
  'order_status', 'pay_time', 'pickup_done_time', 'shipping_carrier',
  'package_list', 'fulfillment_flag', 'days_to_ship', 'checkout_shipping_carrier',
  // 21/10/2026: cidade/estado do destinatário. Fica guardado no bruto do
  // envio (pedido_envio.bruto) e é o que deixa a busca do Financeiro achar
  // pedido por "cidade" e "estado".
  'recipient_address',
].join(',');

async function buscarEnviosPedidos(credenciais, orderSns) {
  const detalhes = [];
  for (let i = 0; i < orderSns.length; i += 50) {
    const lote = orderSns.slice(i, i + 50);
    if (lote.length === 0) continue;
    const data = await chamarDaLoja('/api/v2/order/get_order_detail', {
      ...credenciais,
      query: { order_sn_list: lote.join(','), response_optional_fields: CAMPOS_ENVIO_PEDIDO },
    });
    detalhes.push(...(data.response?.order_list || []));
  }
  return detalhes;
}

// ---------- Estado de destino (07/12/2026) ----------
// O get_order_detail devolve o recipient_address inteiro como "****" nesta
// conta (inclusive estado e CEP). Dois caminhos oficiais trazem o destino:
//  1) get_buyer_invoice_info — dados do comprador para a NF-e (no Brasil a
//     nota exige o endereço), até 100 pedidos por chamada;
//  2) get_shipping_document_data_info — dados da etiqueta, 1 pedido por vez,
//     só depois que o envio foi organizado (há package_number).
// As duas devolvem a resposta CRUA: quem lê (lib/destinoPedido.js) procura o
// estado/CEP de forma tolerante e guarda só a sigla.
async function buscarDadosNotaComprador(credenciais, orderSns) {
  const lista = [];
  for (let i = 0; i < orderSns.length; i += 50) {
    const lote = orderSns.slice(i, i + 50);
    if (!lote.length) continue;
    const data = await chamarDaLoja('/api/v2/order/get_buyer_invoice_info', {
      ...credenciais, method: 'POST', body: { queries: lote.map((sn) => ({ order_sn: sn })) },
    });
    lista.push(...(data.response?.invoice_info_list || data.invoice_info_list || []));
  }
  return lista;
}

async function buscarDadosEtiqueta(credenciais, orderSn, packageNumber) {
  const body = { order_sn: orderSn };
  if (packageNumber) body.package_number = packageNumber;
  const data = await chamarDaLoja('/api/v2/logistics/get_shipping_document_data_info', {
    ...credenciais, method: 'POST', body,
  });
  return data.response || data;
}

// ---------- Conciliação financeira (escrow) ----------
// `escrow_amount` é o valor que a Shopee efetivamente repassa ao vendedor
// naquele pedido: já é líquido de comissão, taxa de serviço, taxa de
// transação, frete e cupons. É o número que sustenta o cálculo real de
// lucratividade — o equivalente exato do net_received_amount do pagamento no
// Mercado Livre.

function extrairOrderIncome(entrada) {
  // A resposta muda de formato entre o endpoint individual e o em lote (e
  // entre regiões): tenta os formatos conhecidos em vez de assumir um só.
  if (!entrada) return null;
  return (
    entrada.order_income
    || entrada.escrow_detail?.order_income
    || entrada.response?.order_income
    || null
  );
}

function extrairLiberacaoEscrow(entrada) {
  if (!entrada) return null;
  const bruto = entrada.escrow_release_time
    ?? entrada.escrow_detail?.escrow_release_time
    ?? entrada.response?.escrow_release_time
    ?? entrada.order_income?.escrow_release_time
    ?? null;
  if (!bruto) return null;
  const segundos = Number(bruto);
  if (!Number.isFinite(segundos) || segundos <= 0) return null;
  return new Date(segundos * 1000);
}

// Busca a conciliação de vários pedidos de uma vez. Tenta primeiro o
// endpoint em lote (50 por chamada); se ele não estiver liberado pro app
// (nem toda conta tem), cai pro individual, que é mais lento mas sempre
// existe. Pedido que ainda não tem escrow (ex.: acabou de ser pago) volta
// sem conciliação em vez de derrubar a sincronização inteira.
async function buscarEscrowEmLote(credenciais, orderSns) {
  const porOrderSn = new Map();
  if (orderSns.length === 0) return porOrderSn;

  let loteIndisponivel = false;
  for (let i = 0; i < orderSns.length; i += 50) {
    const lote = orderSns.slice(i, i + 50);
    if (loteIndisponivel) break;
    try {
      const data = await chamarDaLoja('/api/v2/payment/get_escrow_detail_batch', {
        ...credenciais,
        query: { order_sn_list: lote.join(',') },
      });
      const lista = Array.isArray(data.response) ? data.response : (data.response?.escrow_detail_list || []);
      if (!Array.isArray(lista) || lista.length === 0) {
        loteIndisponivel = true;
        break;
      }
      for (const entrada of lista) {
        const orderSn = entrada.order_sn || entrada.escrow_detail?.order_sn;
        if (!orderSn) continue;
        porOrderSn.set(orderSn, entrada);
      }
    } catch {
      // Endpoint em lote indisponível pro app — desiste dele de uma vez e
      // resolve tudo no individual, sem ficar tentando lote a lote.
      loteIndisponivel = true;
    }
  }

  const faltando = orderSns.filter((sn) => !porOrderSn.has(sn));
  for (const orderSn of faltando) {
    try {
      const data = await chamarDaLoja('/api/v2/payment/get_escrow_detail', {
        ...credenciais,
        query: { order_sn: orderSn },
      });
      if (data.response) porOrderSn.set(orderSn, data.response);
    } catch {
      // Pedido sem conciliação ainda (não liquidado) — segue sem o escrow.
      // O ciclo seguinte tenta de novo (ver atualizarValoresRecebidosShopee).
    }
  }
  return porOrderSn;
}

async function buscarEscrowPorPedido(credenciais, orderSn) {
  const data = await chamarDaLoja('/api/v2/payment/get_escrow_detail', {
    ...credenciais,
    query: { order_sn: orderSn },
  });
  return data.response || null;
}

// Status atual de vários pedidos de uma vez (50 por chamada) — usado pra
// saber quando o escrow deixa de ser "confirmado" e vira "liberado" sem
// precisar de uma chamada por pedido.
async function buscarStatusPedidos(credenciais, orderSns) {
  const porOrderSn = new Map();
  for (let i = 0; i < orderSns.length; i += 50) {
    const lote = orderSns.slice(i, i + 50);
    if (lote.length === 0) continue;
    const data = await chamarDaLoja('/api/v2/order/get_order_detail', {
      ...credenciais,
      query: { order_sn_list: lote.join(','), response_optional_fields: 'order_status' },
    });
    for (const o of data.response?.order_list || []) {
      if (o.order_sn) porOrderSn.set(o.order_sn, o.order_status || null);
    }
  }
  return porOrderSn;
}

async function buscarPedidoPorId(credenciais, orderSn) {
  const data = await chamarDaLoja('/api/v2/order/get_order_detail', {
    ...credenciais,
    query: { order_sn_list: orderSn, response_optional_fields: CAMPOS_DETALHE_PEDIDO },
  });
  const lista = data.response?.order_list || [];
  if (lista.length === 0) throw erroComStatus(`Pedido ${orderSn} não encontrado na Shopee.`, 404);
  return lista[0];
}

// Taxa que a Shopee cobrou naquele pedido. Só existe depois da conciliação
// — sem escrow devolve null (que vira NULL no banco), NUNCA 0: "não
// informado" e "tarifa zero" são coisas diferentes, e tratar um como o
// outro faz a aba "Taxas Cobradas" acusar divergência que não existe
// (mesma distinção já feita no Mercado Livre em calcularTaxaMarketplaceDaOrder).
function calcularTaxaMarketplaceDoEscrow(orderIncome) {
  if (!orderIncome) return null;
  const campos = ['commission_fee', 'service_fee', 'transaction_fee'];
  const algumInformado = campos.some((c) => orderIncome[c] !== undefined && orderIncome[c] !== null);
  if (!algumInformado) return null;
  return campos.reduce((soma, c) => soma + (Number(orderIncome[c]) || 0), 0);
}

// Converte um pedido da Shopee (detalhe + escrow já anexado em
// `order.order_income` / `order._escrow`) pro formato genérico usado pelo
// sincronizador (server/src/lib/marketplaceSync.js).
function mapearPedido(order) {
  const itens = (order.item_list || []).map((it) => ({
    skuExterno: it.model_sku || it.item_sku || null,
    eanExterno: null,
    tituloExterno: [it.item_name, it.model_name].filter(Boolean).join(' - '),
    quantidade: Number(it.model_quantity_purchased) || 1,
    valorUnitario: Number(it.model_discounted_price ?? it.model_original_price) || 0,
    // ID do anúncio na Shopee. É o que permite separar "Vendas por Anúncio"
    // de "Vendas por Produto" e, principalmente, ratear o custo de Shopee
    // Ads por anúncio (ver ads_metricas_diarias).
    anuncioIdExterno: it.item_id ? String(it.item_id) : null,
  }));

  const renda = order.order_income || null;
  const taxaMarketplace = calcularTaxaMarketplaceDoEscrow(renda);

  // O valor que a Shopee pagou DE VERDADE. Enquanto o pedido não é
  // concluído esse número ainda pode mudar (ajuste de frete, devolução
  // parcial), por isso ele entra como "confirmado" e é reconferido a cada
  // ciclo até a Shopee liberar o repasse — exatamente o mesmo ciclo de vida
  // do valor recebido do Mercado Livre.
  const valorRecebido = renda && renda.escrow_amount !== undefined && renda.escrow_amount !== null
    ? Number(renda.escrow_amount)
    : null;
  const liberacaoEscrow = extrairLiberacaoEscrow(order._escrow);
  const liberado = valorRecebido !== null && (
    (liberacaoEscrow !== null && liberacaoEscrow.getTime() <= Date.now())
    || order.order_status === 'COMPLETED'
  );

  // O nome exato do campo/valor pode variar (ex: "ShopeePay", "Pix",
  // "Cartão de Crédito") — checa case-insensitive por "pix" em vez de
  // comparar com um valor fixo, pra não quebrar se vier com outra grafia.
  const formaPagamento = String(order.payment_method || '').toLowerCase().includes('pix') ? 'pix' : 'outro';

  // Frete pago pelo comprador. É informativo (o relatório mostra, mas não
  // subtrai) — o frete que sai do bolso da loja já está descontado dentro do
  // escrow_amount, então subtrair de novo aqui contaria duas vezes.
  const valorFrete = renda && renda.buyer_paid_shipping_fee !== undefined && renda.buyer_paid_shipping_fee !== null
    ? Number(renda.buyer_paid_shipping_fee) || 0
    : Number(order.estimated_shipping_fee) || 0;

  return {
    marketplace: 'shopee',
    idExterno: order.order_sn,
    numeroExterno: order.order_sn,
    dataPedido: order.create_time ? dataPedidoBrasil(order.create_time) : null,
    clienteNome: order.buyer_username || 'Comprador Shopee',
    valorFrete,
    taxaMarketplace,
    formaPagamento,
    // A Shopee identifica a conciliação pelo próprio número do pedido — não
    // existe um "id de pagamento" separado como no Mercado Livre.
    pagamentoIdExterno: order.order_sn || null,
    // A Shopee não quebra o carrinho em pedidos irmãos (cada order_sn já é a
    // compra inteira), então não existe pacote a agrupar.
    packId: null,
    valorRecebido,
    valorRecebidoStatus: valorRecebido === null ? null : (liberado ? 'liberado' : 'confirmado'),
    valorRecebidoLiberacaoEm: liberacaoEscrow,
    statusExterno: order.order_status || null,
    // Expedição (28/09/2026): início do relógio de envio.
    pagoEm: Number(order.pay_time) > 0 ? new Date(Number(order.pay_time) * 1000).toISOString() : null,
    itens,
  };
}

// Busca os pedidos criados a partir de `desdeUnix` (epoch em segundos), em
// TODOS os status que representam venda (tudo menos UNPAID e CANCELLED), já
// com o detalhe dos itens e a conciliação financeira anexada.
//
// `jaImportados` é o conjunto de order_sn que já existem no nosso banco.
// Eles são descartados logo depois da LISTAGEM (que é uma chamada só por
// página, barata) e nunca chegam a pedir detalhe nem conciliação — que são
// caros: uma chamada por pedido. Sem esse filtro, a cada ciclo de 5 min a
// janela inteira de 7 dias era rebuscada do zero, pedido por pedido, mesmo
// já estando toda importada: virava dezenas de milhares de chamadas por dia
// à toa, e o dado novo era jogado fora logo em seguida (importarPedido
// ignora pedido que já existe). A atualização da conciliação de pedido já
// importado é feita à parte, em lote pequeno e só enquanto o repasse não
// foi liberado — ver atualizarValoresRecebidosShopee em marketplaceSync.js.
async function buscarPedidos({ partnerId, partnerKey, accessToken, shopId, desdeUnix, jaImportados }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const conhecidos = jaImportados instanceof Set ? jaImportados : new Set(jaImportados || []);
  const statusPorOrderSn = await listarOrderSns({ ...credenciais, desdeUnix });
  const orderSns = [...statusPorOrderSn.entries()]
    .filter(([, status]) => !status || !STATUS_NAO_IMPORTAVEIS.has(status))
    .map(([orderSn]) => orderSn)
    .filter((orderSn) => !conhecidos.has(orderSn));
  if (orderSns.length === 0) return [];

  const detalhes = await buscarDetalhesPedidos(credenciais, orderSns);
  // Alguns status só aparecem na listagem; garante que o detalhe carrega o
  // status pra decisão de "liberado" mais abaixo.
  for (const detalhe of detalhes) {
    if (!detalhe.order_status) detalhe.order_status = statusPorOrderSn.get(detalhe.order_sn) || null;
  }
  const naoPagos = new Set(detalhes.filter((d) => STATUS_NAO_IMPORTAVEIS.has(d.order_status)).map((d) => d.order_sn));
  const importaveis = detalhes.filter((d) => !naoPagos.has(d.order_sn));

  const escrowPorOrderSn = await buscarEscrowEmLote(credenciais, importaveis.map((d) => d.order_sn));
  for (const detalhe of importaveis) {
    const entrada = escrowPorOrderSn.get(detalhe.order_sn) || null;
    detalhe._escrow = entrada;
    detalhe.order_income = extrairOrderIncome(entrada);
  }
  return importaveis;
}

// Números de pedido cancelados na janela — a Shopee só devolve o status
// atual, então basta listar quem está em CANCELLED. Mesmo papel de
// buscarIdsPedidosCancelados no Mercado Livre.
async function buscarIdsPedidosCancelados({ partnerId, partnerKey, accessToken, shopId, desdeUnix }) {
  const encontrados = await listarOrderSns({
    partnerId, partnerKey, accessToken, shopId, desdeUnix, status: 'CANCELLED',
  });
  return [...encontrados.keys()];
}

// ---------- Devoluções ----------
// Só LISTA (não muda situação de pedido sozinho): uma devolução aceita já
// aparece no escrow do pedido como valor menor, e é o escrow que manda no
// cálculo. Mexer na situação por fora arriscaria descontar duas vezes.
//
// 23/09/2026: a listagem de devoluções tem o MESMO teto de 15 dias entre
// create_time_from e create_time_to que a listagem de pedidos. O Pós-venda
// pedia 90 dias numa chamada só e a Shopee respondia erro em toda loja —
// era o "ERRO" na coluna Devolução do quadro de lojas, nas duas lojas. Agora
// a janela é quebrada em pedaços de 15 dias, como `listarOrderSns` já faz.
async function buscarDevolucoes({ partnerId, partnerKey, accessToken, shopId, desdeUnix, ateUnix }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const fim = ateUnix || Math.floor(Date.now() / 1000);
  const vistos = new Map(); // return_sn -> devolução (a mesma pode aparecer em dois pedaços se foi atualizada)
  let inicioJanela = desdeUnix;
  // A paginação do get_return_list começa em ZERO (03/11/2026). Começando em
  // 1, a primeira página de cada janela de 15 dias nunca era lida: janela com
  // até 100 devoluções voltava VAZIA, e as maiores perdiam as 100 primeiras.
  // Em produção, nenhuma devolução da Shopee criada depois de 15/10/2026 tinha
  // chegado ao Pós-venda, e a leitura ao vivo dos últimos 20 dias voltava
  // zerada. Se a API um dia recusar o 0, cai para 1 em vez de parar a leitura.
  let primeiraPagina = 0;
  while (inicioJanela < fim) {
    const fimJanela = Math.min(inicioJanela + JANELA_MAXIMA_SEGUNDOS, fim);
    for (let pagina = 0; pagina < 20; pagina += 1) {
      const pedirPagina = (n) => chamarDaLoja('/api/v2/returns/get_return_list', {
        ...credenciais,
        query: {
          page_no: String(n),
          page_size: '100',
          create_time_from: String(inicioJanela),
          create_time_to: String(fimJanela),
        },
      });
      let data;
      try {
        data = await pedirPagina(primeiraPagina + pagina);
      } catch (err) {
        if (primeiraPagina === 0 && pagina === 0 && /page_no|page/i.test(String(err.message || ''))) {
          primeiraPagina = 1;
          data = await pedirPagina(1);
        } else {
          throw err;
        }
      }
      const lista = data.response?.return || data.response?.return_list || [];
      for (const d of lista) vistos.set(d.return_sn || `${d.order_sn}-${d.create_time}`, d);
      if (!data.response?.more) break;
    }
    inicioJanela = fimJanela;
  }
  const devolucoes = [...vistos.values()];
  return devolucoes.map((d) => ({
    returnSn: d.return_sn || null,
    orderSn: d.order_sn || null,
    status: d.status || null,
    motivo: d.reason || d.text_reason || null,
    valorReembolso: Number(d.refund_amount) || 0,
    moeda: d.currency || 'BRL',
    criadoEm: d.create_time ? new Date(d.create_time * 1000).toISOString() : null,
    atualizadoEm: d.update_time ? new Date(d.update_time * 1000).toISOString() : null,
    itens: (d.item || d.item_list || []).map((it) => ({
      itemId: it.item_id ? String(it.item_id) : null,
      nome: it.name || it.item_name || null,
      sku: it.model_sku || it.item_sku || null,
      quantidade: Number(it.amount ?? it.quantity) || 0,
    })),
  }));
}

// ---------- Publicidade (Shopee Ads) ----------
// Mesmo objetivo do Mercado Ads: puxar o gasto de anúncio DIA A DIA e por
// anúncio, pra dar pra ratear em cima das vendas de verdade daquele dia na
// Lucratividade. Na Shopee o gasto vem por CAMPANHA; nas campanhas de
// produto cada campanha é de um anúncio só (item_id), e é assim que o custo
// vira custo por anúncio. Campanha sem item_id identificável não é
// inventada em cima de nenhum pedido — vira gasto não atribuído (ver
// custoAdsNaoAtribuido em calcularRelatorioPedidos).

// A API de Ads da Shopee documenta a data no formato DD-MM-YYYY, mas
// algumas regiões aceitam/exigem YYYY-MM-DD. Em vez de adivinhar, tenta o
// documentado e, se a API recusar o parâmetro, repete no outro formato e
// lembra qual funcionou nesse processo.
let formatoDataAdsPreferido = 'DD-MM-YYYY';

function formatarDataAds(dataIso, formato) {
  const [ano, mes, dia] = dataIso.split('-');
  return formato === 'DD-MM-YYYY' ? `${dia}-${mes}-${ano}` : `${ano}-${mes}-${dia}`;
}

async function chamarAdsComData(path, credenciais, montarQuery) {
  const ordem = formatoDataAdsPreferido === 'DD-MM-YYYY'
    ? ['DD-MM-YYYY', 'YYYY-MM-DD']
    : ['YYYY-MM-DD', 'DD-MM-YYYY'];
  let ultimoErro = null;
  for (const formato of ordem) {
    try {
      const data = await chamarDaLoja(path, { ...credenciais, query: montarQuery(formato) });
      formatoDataAdsPreferido = formato;
      return data;
    } catch (err) {
      ultimoErro = err;
      // Só vale insistir com o outro formato quando o erro é de parâmetro.
      if (!String(err.codigoShopee || '').includes('param')) throw err;
    }
  }
  throw ultimoErro;
}

async function listarCampanhasAds({ partnerId, partnerKey, accessToken, shopId }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const campanhas = [];
  for (let pagina = 0; pagina < 20; pagina += 1) {
    const data = await chamarDaLoja('/api/v2/ads/get_product_level_campaign_id_list', {
      ...credenciais,
      query: { offset: String(pagina * 100), limit: '100' },
    });
    const lista = data.response?.campaign_list || [];
    campanhas.push(...lista);
    if (!data.response?.has_next_page) break;
    if (lista.length === 0) break;
  }
  return campanhas;
}

function extrairMetricaAds(m) {
  return {
    impressoes: Number(m.impression ?? m.impressions) || 0,
    cliques: Number(m.click ?? m.clicks) || 0,
    custo: Number(m.expense ?? m.cost) || 0,
    vendasDiretasQtd: Number(m.direct_order ?? m.direct_order_amount_count) || 0,
    vendasDiretasValor: Number(m.direct_gmv) || 0,
    // "broad" na Shopee é o total (direto + indireto); o indireto é a
    // diferença, do mesmo jeito que o Mercado Livre separa direto/indireto.
    vendasIndiretasQtd: Math.max(0, (Number(m.broad_order) || 0) - (Number(m.direct_order) || 0)),
    vendasIndiretasValor: Math.max(0, (Number(m.broad_gmv) || 0) - (Number(m.direct_gmv) || 0)),
  };
}

// Métricas de todos os anúncios num dia. Devolve uma linha por anúncio
// (item_id) — mesma forma da função equivalente do Mercado Livre, pra
// alimentar ads_metricas_diarias sem o orquestrador precisar saber de qual
// marketplace veio.
// O desempenho diário identifica só a CAMPANHA — não diz de qual anúncio
// ela é. Sem o item_id não há como ligar o gasto à venda, e o custo inteiro
// cai no balde de "não atribuído" (foi exatamente o que aconteceu na
// primeira sincronização de verdade: 196 linhas, todas como
// `campanha:113721779` e sem produto). A configuração da campanha traz esse
// vínculo; como campanha de produto é sempre do mesmo anúncio, resolve-se
// uma vez e guarda em cache no processo.
const itemPorCampanhaCache = new Map();

function extrairItemIdDaCampanha(entrada) {
  if (!entrada) return null;
  const candidatos = [
    entrada.item_id,
    entrada.common_info?.item_id,
    entrada.campaign_info?.item_id,
    Array.isArray(entrada.item_id_list) && entrada.item_id_list.length === 1 ? entrada.item_id_list[0] : null,
    Array.isArray(entrada.common_info?.item_id_list) && entrada.common_info.item_id_list.length === 1
      ? entrada.common_info.item_id_list[0]
      : null,
  ];
  const achado = candidatos.find((v) => v !== undefined && v !== null && String(v).length > 0);
  return achado ? String(achado) : null;
}

async function resolverAnunciosDasCampanhas(credenciais, campaignIds) {
  const mapa = new Map();
  const faltando = [];
  for (const id of campaignIds) {
    const chaveCache = `${credenciais.shopId}::${id}`;
    if (itemPorCampanhaCache.has(chaveCache)) {
      mapa.set(String(id), itemPorCampanhaCache.get(chaveCache));
    } else {
      faltando.push(id);
    }
  }

  for (let i = 0; i < faltando.length; i += 50) {
    const lote = faltando.slice(i, i + 50);
    try {
      const data = await chamarDaLoja('/api/v2/ads/get_product_level_campaign_setting_info', {
        ...credenciais,
        query: { campaign_id_list: lote.join(','), info_type_list: '1,2,3' },
      });
      for (const entrada of data.response?.campaign_list || []) {
        const campanhaId = entrada.campaign_id ? String(entrada.campaign_id) : null;
        if (!campanhaId) continue;
        const itemId = extrairItemIdDaCampanha(entrada);
        mapa.set(campanhaId, itemId);
        itemPorCampanhaCache.set(`${credenciais.shopId}::${campanhaId}`, itemId);
      }
    } catch {
      // Lote pontual falhando não pode derrubar a sincronização inteira —
      // essas campanhas seguem sem anúncio identificado (gasto não
      // atribuído) e são tentadas de novo no próximo ciclo.
    }
  }
  return mapa;
}

async function buscarMetricasAnunciosPorDia({ partnerId, partnerKey, accessToken, shopId, data: dia }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const campanhas = await listarCampanhasAds(credenciais);
  if (campanhas.length === 0) return [];

  const ids = campanhas.map((c) => c.campaign_id).filter(Boolean);
  const itemPorCampanha = await resolverAnunciosDasCampanhas(credenciais, ids);
  const porAnuncio = new Map();

  for (let i = 0; i < ids.length; i += 100) {
    const lote = ids.slice(i, i + 100);
    const resposta = await chamarAdsComData(
      '/api/v2/ads/get_product_campaign_daily_performance',
      credenciais,
      (formato) => ({
        campaign_id_list: lote.join(','),
        start_date: formatarDataAds(dia, formato),
        end_date: formatarDataAds(dia, formato),
      })
    );
    const lista = resposta.response?.campaign_list || [];
    for (const campanha of lista) {
      const campanhaId = campanha.campaign_id ? String(campanha.campaign_id) : null;
      const itemId = extrairItemIdDaCampanha(campanha) || (campanhaId ? itemPorCampanha.get(campanhaId) : null);
      // Sem anúncio identificável, o gasto continua sendo real — só não dá
      // pra dizer de qual anúncio ele é. Guarda numa chave própria de
      // campanha, que nunca casa com item de pedido nenhum e por isso cai
      // no balde de "gasto de Ads não atribuído" do relatório, em vez de
      // ser espalhado por chute em cima de alguma venda.
      const chave = itemId || `campanha:${campanhaId}`;
      for (const m of campanha.metrics_list || []) {
        const metrica = extrairMetricaAds(m);
        const anterior = porAnuncio.get(chave);
        if (anterior) {
          anterior.impressoes += metrica.impressoes;
          anterior.cliques += metrica.cliques;
          anterior.custo += metrica.custo;
          anterior.vendasDiretasQtd += metrica.vendasDiretasQtd;
          anterior.vendasDiretasValor += metrica.vendasDiretasValor;
          anterior.vendasIndiretasQtd += metrica.vendasIndiretasQtd;
          anterior.vendasIndiretasValor += metrica.vendasIndiretasValor;
        } else {
          porAnuncio.set(chave, {
            itemId: chave,
            campanhaId,
            campanhaNome: campanha.campaign_name || null,
            ...metrica,
          });
        }
      }
    }
  }
  return [...porAnuncio.values()];
}

// Campanhas com métricas agregadas do período — usado só pra exibição na
// aba de Publicidade (o rateio de custo usa a função por dia acima).
async function buscarCampanhasAds({ partnerId, partnerKey, accessToken, shopId, dataInicio, dataFim }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const campanhas = await listarCampanhasAds(credenciais);
  if (campanhas.length === 0) return [];
  const ids = campanhas.map((c) => c.campaign_id).filter(Boolean);
  const itemPorCampanha = await resolverAnunciosDasCampanhas(credenciais, ids);
  const resultado = [];

  for (let i = 0; i < ids.length; i += 100) {
    const lote = ids.slice(i, i + 100);
    const resposta = await chamarAdsComData(
      '/api/v2/ads/get_product_campaign_daily_performance',
      credenciais,
      (formato) => ({
        campaign_id_list: lote.join(','),
        start_date: formatarDataAds(dataInicio, formato),
        end_date: formatarDataAds(dataFim, formato),
      })
    );
    for (const campanha of resposta.response?.campaign_list || []) {
      const soma = (campanha.metrics_list || []).reduce((acc, m) => {
        const metrica = extrairMetricaAds(m);
        return {
          impressoes: acc.impressoes + metrica.impressoes,
          cliques: acc.cliques + metrica.cliques,
          custo: acc.custo + metrica.custo,
          vendasDiretasQtd: acc.vendasDiretasQtd + metrica.vendasDiretasQtd,
          vendasDiretasValor: acc.vendasDiretasValor + metrica.vendasDiretasValor,
          vendasIndiretasQtd: acc.vendasIndiretasQtd + metrica.vendasIndiretasQtd,
          vendasIndiretasValor: acc.vendasIndiretasValor + metrica.vendasIndiretasValor,
        };
      }, { impressoes: 0, cliques: 0, custo: 0, vendasDiretasQtd: 0, vendasDiretasValor: 0, vendasIndiretasQtd: 0, vendasIndiretasValor: 0 });
      const vendasValor = soma.vendasDiretasValor + soma.vendasIndiretasValor;
      // Mesmo formato das campanhas do Mercado Livre (id/nome/status/
      // metricas{}) — assim a aba de Publicidade renderiza as duas lojas na
      // mesma tabela, sem um caminho de tela por marketplace.
      resultado.push({
        id: campanha.campaign_id ? String(campanha.campaign_id) : null,
        nome: campanha.campaign_name || `Campanha ${campanha.campaign_id}`,
        status: campanha.campaign_status || campanha.state || null,
        estrategia: campanha.bidding_method || campanha.ad_type || null,
        acosAlvo: null,
        roasAlvo: campanha.roi_target != null ? Number(campanha.roi_target) : null,
        orcamentoDiario: campanha.daily_budget != null ? Number(campanha.daily_budget) : null,
        anuncioId: extrairItemIdDaCampanha(campanha) || itemPorCampanha.get(String(campanha.campaign_id)) || null,
        metricas: {
          impressoes: soma.impressoes,
          cliques: soma.cliques,
          custo: soma.custo,
          cpc: soma.cliques > 0 ? soma.custo / soma.cliques : null,
          ctr: soma.impressoes > 0 ? soma.cliques / soma.impressoes : null,
          acos: vendasValor > 0 ? soma.custo / vendasValor : null,
          roas: soma.custo > 0 ? vendasValor / soma.custo : null,
          vendasDiretasValor: soma.vendasDiretasValor,
          vendasDiretasQtd: soma.vendasDiretasQtd,
          vendasIndiretasValor: soma.vendasIndiretasValor,
          vendasIndiretasQtd: soma.vendasIndiretasQtd,
        },
      });
    }
  }
  return resultado;
}

async function buscarSaldoAds({ partnerId, partnerKey, accessToken, shopId }) {
  const data = await chamarDaLoja('/api/v2/ads/get_total_balance', { partnerId, partnerKey, accessToken, shopId });
  return {
    saldo: Number(data.response?.total_balance ?? data.total_balance) || 0,
    atualizadoEm: data.response?.data_timestamp
      ? new Date(Number(data.response.data_timestamp) * 1000).toISOString()
      : null,
  };
}

// ---------- Saúde da conta e avaliações ----------
async function buscarDesempenhoLoja({ partnerId, partnerKey, accessToken, shopId }) {
  const data = await chamarDaLoja('/api/v2/account_health/get_shop_performance', {
    partnerId, partnerKey, accessToken, shopId,
  });
  const r = data.response || {};
  return {
    notaGeral: Number(r.overall_performance?.rating ?? 0) || 0,
    reprovadosCumprimento: Number(r.overall_performance?.fulfillment_failed ?? 0) || 0,
    reprovadosAnuncio: Number(r.overall_performance?.listing_failed ?? 0) || 0,
    reprovadosAtendimento: Number(r.overall_performance?.custom_service_failed ?? 0) || 0,
    metricas: (r.metric_list || []).map((m) => ({
      id: m.metric_id ?? null,
      nome: m.metric_name || null,
      unidade: m.metric_type ?? null,
      valorAtual: m.current_period === undefined ? null : Number(m.current_period),
      valorAnterior: m.last_period === undefined ? null : Number(m.last_period),
      meta: m.target?.value === undefined ? null : Number(m.target.value),
      comparadorMeta: m.target?.comparator || null,
    })),
  };
}

// Avaliações dos compradores. Sem item_id, a Shopee devolve os comentários
// da loja inteira — é o que interessa aqui (nota média e distribuição de
// estrelas), no mesmo formato que a tela já usa pro Mercado Livre.
async function buscarAvaliacoesLoja({ partnerId, partnerKey, accessToken, shopId, paginas = 3 }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const estrelas = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  const recentes = [];
  let cursor = '';
  let total = 0;

  for (let pagina = 0; pagina < paginas; pagina += 1) {
    const data = await chamarDaLoja('/api/v2/product/get_comment', {
      ...credenciais,
      query: { cursor, page_size: '100' },
    });
    const lista = data.response?.item_comment_list || [];
    for (const c of lista) {
      const nota = Number(c.rating_star) || 0;
      if (estrelas[nota] !== undefined) estrelas[nota] += 1;
      total += 1;
      if (recentes.length < 20) {
        recentes.push({
          id: c.comment_id != null ? String(c.comment_id) : null,
          anuncioId: c.item_id ? String(c.item_id) : null,
          nota,
          comentario: c.comment || '',
          comprador: c.buyer_username || null,
          data: c.create_time ? new Date(c.create_time * 1000).toISOString() : null,
        });
      }
    }
    if (!data.response?.more) break;
    cursor = data.response.next_cursor || '';
    if (!cursor) break;
  }

  const somaNotas = Object.entries(estrelas).reduce((s, [nota, qtd]) => s + Number(nota) * qtd, 0);
  return {
    notaMedia: total > 0 ? somaNotas / total : 0,
    totalAvaliacoes: total,
    estrelas,
    recentes,
  };
}

// ---------- Extrato financeiro (carteira da loja) ----------
//
// O escrow diz quanto a Shopee repassa POR PEDIDO. O extrato é outra coisa:
// é o histórico da carteira da loja, onde entram também o débito de Ads, o
// estorno de uma devolução, o ajuste manual da Shopee e o saque pro banco.
// `get_wallet_transaction_list` é o equivalente exato do extrato que aparece
// em "Minha Carteira" no Seller Centre.
//
// A API devolve `amount` sempre POSITIVO e informa a direção em `money_flow`
// (MONEY_IN / MONEY_OUT) — a conversão pro valor assinado que o nosso
// extrato usa é feita aqui, num lugar só.
const TIPO_POR_TRANSACAO_SHOPEE = {
  ORDER: 'repasse_venda',
  ESCROW_VERIFIED_ADD: 'repasse_venda',
  ESCROW_VERIFIED_MINUS: 'ajuste',
  REFUND: 'devolucao',
  REVERSE: 'devolucao',
  ADJUSTMENT: 'ajuste',
  WITHDRAWAL_CREATED: 'saque',
  WITHDRAWAL_COMPLETED: 'saque',
  WITHDRAWAL_FAILED: 'saque',
  WITHDRAWAL_ROLLBACK: 'saque',
  FAST_ESCROW: 'antecipacao',
  LOAN: 'antecipacao',
  LOAN_REPAYMENT: 'antecipacao',
};

// Rótulos de Ads/marketing não são um `transaction_type` próprio na Shopee —
// chegam como ADJUSTMENT com a razão no texto. Sem esta checagem, todo o
// gasto de publicidade cairia no balde genérico de "ajuste" e o financeiro
// não teria como separar.
const PISTAS_ADS_SHOPEE = ['ads', 'advertis', 'anunci', 'publicid', 'marketing', 'paid ad'];
const PISTAS_TAXA_SHOPEE = ['fee', 'taxa', 'comiss', 'penalt', 'multa', 'service charge'];

function tipoNormalizadoShopee(transacao) {
  const tipoBruto = String(transacao.transaction_type || '').toUpperCase();
  // As pistas são procuradas só no texto livre (motivo/descrição), nunca no
  // `transaction_type` — senão um tipo que por acaso contenha "fee" no nome
  // reclassificaria transação legítima de pedido.
  const texto = `${transacao.reason || ''} ${transacao.description || ''}`.toLowerCase();
  const temPista = (lista) => lista.some((p) => texto.includes(p));

  if (temPista(PISTAS_ADS_SHOPEE) || tipoBruto.includes('ADS')) return 'ads';

  const direto = TIPO_POR_TRANSACAO_SHOPEE[tipoBruto];
  // ADJUSTMENT é o balde genérico da Shopee: multa por atraso, taxa de
  // programa e correção de frete chegam todas assim, com a natureza real só
  // no motivo. Sem essa checagem, o financeiro veria "ajuste" onde na
  // verdade é cobrança da plataforma.
  if (direto === 'ajuste' && temPista(PISTAS_TAXA_SHOPEE)) return 'taxa';
  if (direto) return direto;
  if (temPista(PISTAS_TAXA_SHOPEE)) return 'taxa';
  // Tipo desconhecido não é chutado dentro do mais parecido — vira "outros"
  // com o rótulo original preservado (REGRA 2).
  return 'outros';
}

// Percorre o extrato da carteira na janela pedida, quebrando em pedaços de
// 15 dias (mesmo teto duro da listagem de pedidos) e paginando cada pedaço.
// `maxPaginasPorJanela` é uma trava de segurança: loja com muito movimento
// não pode fazer um ciclo de sincronização rodar pra sempre.
async function buscarExtratoCarteira({ partnerId, partnerKey, accessToken, shopId, desdeUnix, ateUnix, maxPaginasPorJanela = 40 }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const fim = ateUnix || Math.floor(Date.now() / 1000);
  const transacoes = [];

  for (let inicio = desdeUnix; inicio < fim; inicio += JANELA_MAXIMA_SEGUNDOS) {
    const fimJanela = Math.min(inicio + JANELA_MAXIMA_SEGUNDOS - 1, fim);
    for (let pagina = 0; pagina < maxPaginasPorJanela; pagina += 1) {
      const data = await chamarDaLoja('/api/v2/payment/get_wallet_transaction_list', {
        ...credenciais,
        query: {
          page_no: String(pagina),
          page_size: '100',
          create_time_from: String(inicio),
          create_time_to: String(fimJanela),
        },
      });
      const lista = data.response?.transaction_list || [];
      for (const t of lista) transacoes.push(t);
      if (!data.response?.more || lista.length === 0) break;
    }
  }
  return transacoes;
}

// Converte uma transação crua da carteira no lançamento normalizado do
// nosso extrato. Devolve null quando falta data ou valor — linha sem data
// ou sem valor não entra no extrato como zero (REGRA 2); quem chama conta
// as descartadas e registra a ressalva.
function mapearTransacaoCarteira(t) {
  const criadoEm = Number(t.create_time);
  const valorBruto = Number(t.amount);
  if (!Number.isFinite(criadoEm) || criadoEm <= 0) return null;
  if (!Number.isFinite(valorBruto)) return null;

  // money_flow é o campo oficial; algumas contas devolvem só o sinal no
  // próprio amount. Quando os dois existem, money_flow manda.
  const fluxo = String(t.money_flow || '').toUpperCase();
  let valor = Math.abs(valorBruto);
  if (fluxo === 'MONEY_OUT') valor = -valor;
  else if (fluxo === 'MONEY_IN') valor = Math.abs(valorBruto);
  else valor = valorBruto;

  const idExterno = t.transaction_id != null
    ? String(t.transaction_id)
    : `carteira:${criadoEm}:${t.order_sn || t.refund_sn || 'sem-pedido'}`;

  return {
    idExterno,
    tipo: tipoNormalizadoShopee(t),
    descricaoExterna: t.reason || t.description || t.transaction_type || null,
    dataLiberacao: dataPedidoBrasil(criadoEm),
    dataEvento: new Date(criadoEm * 1000).toISOString(),
    valor,
    moeda: t.currency || 'BRL',
    pedidoIdExterno: t.order_sn || null,
    // A Shopee devolve root_withdrawal_id = 0 em quase tudo (inclusive no
    // próprio saque). Gravado como "0", TODOS os saques da loja viravam um
    // repasse só — a aba Repasses mostrava uma linha por loja e o total
    // "transferido para o banco" ficava só com o maior saque. Zero = sem
    // repasse; o saque usa o próprio id (ver financeiroExtrato.js).
    repasseIdExterno: t.root_withdrawal_id != null && String(t.root_withdrawal_id) !== '0'
      ? String(t.root_withdrawal_id) : null,
    // A Shopee marca a transação como COMPLETED quando o dinheiro já é da
    // loja. Qualquer outro status é dinheiro ainda em trânsito e não pode
    // ser somado junto com o liberado.
    status: String(t.status || '').toUpperCase() === 'COMPLETED' ? 'liberado' : 'pendente',
    detalhe: {
      transactionType: t.transaction_type || null,
      status: t.status || null,
      moneyFlow: t.money_flow || null,
      saldoApos: Number.isFinite(Number(t.current_balance)) ? Number(t.current_balance) : null,
      taxaTransacao: Number.isFinite(Number(t.transaction_fee)) ? Number(t.transaction_fee) : null,
      refundSn: t.refund_sn || null,
      withdrawalType: t.withdrawal_type || null,
    },
  };
}

// ===========================================================================
// CATÁLOGO ANUNCIADO (aba Marketplace › Anúncios, 04/09/2026)
// ===========================================================================
// Só leitura e escrita de anúncio. Nada daqui pra baixo é usado pelo
// sincronismo de pedidos, pela Lucratividade ou pelo Financeiro.

const STATUS_ANUNCIO_SHOPEE = {
  NORMAL: 'ativo',
  UNLIST: 'pausado',
  BANNED: 'violacao',
  DELETED: 'encerrado',
  REVIEWING: 'em_analise',
};

// A Shopee pagina a lista de produtos por offset, em blocos de 100, e um
// item_status por chamada — por isso o laço externo pelos quatro status.
// Pedir só NORMAL esconderia o anúncio pausado e o banido, que são
// exatamente os dois que interessa ver na tela.
async function listarItemIds(credenciais) {
  const ids = [];
  for (const status of ['NORMAL', 'UNLIST', 'BANNED']) {
    let offset = 0;
    for (let pagina = 0; pagina < 200; pagina += 1) {
      const data = await chamarDaLoja('/api/v2/product/get_item_list', {
        ...credenciais,
        query: { offset: String(offset), page_size: '100', item_status: status },
      });
      const lote = data.response?.item || [];
      for (const item of lote) ids.push({ itemId: String(item.item_id), statusExterno: item.item_status || status });
      if (!data.response?.has_next_page || lote.length === 0) break;
      offset = data.response?.next_offset ?? offset + lote.length;
    }
  }
  // A mesma loja pode devolver o item em mais de um status entre chamadas
  // (o estado muda no meio da varredura) — fica o primeiro visto.
  const porId = new Map();
  for (const entrada of ids) if (!porId.has(entrada.itemId)) porId.set(entrada.itemId, entrada);
  return [...porId.values()];
}

// Detalhe em lote: get_item_base_info aceita até 50 ids por chamada.
async function buscarInfoBaseItens(credenciais, itemIds) {
  const itens = [];
  for (let i = 0; i < itemIds.length; i += 50) {
    const lote = itemIds.slice(i, i + 50);
    const data = await chamarDaLoja('/api/v2/product/get_item_base_info', {
      ...credenciais,
      query: { item_id_list: lote.join(','), need_tax_info: 'false', need_complaint_policy: 'false' },
    });
    itens.push(...(data.response?.item_list || []));
  }
  return itens;
}

// Variações (models). Na Shopee o PREÇO e o ESTOQUE moram na variação, não
// no anúncio — o anúncio só tem a faixa. Por isso a varredura busca os
// models de cada item: sem isso não dá pra dizer o preço de nada.
async function buscarModelsDoItem(credenciais, itemId) {
  const data = await chamarDaLoja('/api/v2/product/get_model_list', {
    ...credenciais,
    query: { item_id: String(itemId) },
  });
  const tiers = data.response?.tier_variation || [];
  return (data.response?.model || []).map((m) => {
    // model.tier_index aponta a posição do nome da opção dentro de cada
    // eixo de variação (0 = geralmente cor, 1 = tamanho). É assim que se
    // recompõe "PRETO / GG" — a Shopee não manda o texto pronto.
    const nomes = (m.tier_index || []).map((idx, eixo) => tiers[eixo]?.option_list?.[idx]?.option || null);
    return {
      variacaoIdExterna: String(m.model_id),
      skuExterno: m.model_sku || null,
      cor: nomes[0] || null,
      tamanho: nomes[1] || null,
      // A Shopee manda preço em `current_price`/`original_price` dentro de
      // price_info. Já vem na moeda da loja (BRL), sem divisão por 100.
      preco: m.price_info?.[0]?.current_price != null ? Number(m.price_info[0].current_price) : null,
      precoOriginal: m.price_info?.[0]?.original_price != null ? Number(m.price_info[0].original_price) : null,
      estoque: m.stock_info_v2?.summary_info?.total_available_stock != null
        ? Number(m.stock_info_v2.summary_info.total_available_stock)
        : null,
      bruto: m,
    };
  });
}

function mapearAnuncioShopee(item, variacoes) {
  const precos = variacoes.map((v) => v.preco).filter((p) => p != null);
  const estoques = variacoes.map((v) => v.estoque).filter((e) => e != null);
  return {
    anuncioIdExterno: String(item.item_id),
    titulo: item.item_name || null,
    skuExterno: item.item_sku || null,
    // Anúncio sem variação: a Shopee devolve um único model, então o preço
    // do anúncio é o menor dos models. Quando não veio model nenhum o campo
    // fica NULO — não é zero, é "não foi possível ler".
    preco: precos.length ? Math.min(...precos) : (item.price_info?.[0]?.current_price != null ? Number(item.price_info[0].current_price) : null),
    precoOriginal: item.price_info?.[0]?.original_price != null ? Number(item.price_info[0].original_price) : null,
    estoque: estoques.length
      ? estoques.reduce((s, e) => s + e, 0)
      : (item.stock_info_v2?.summary_info?.total_available_stock != null
        ? Number(item.stock_info_v2.summary_info.total_available_stock)
        : null),
    // Ver a nota em mercadoLivre.js: desconhecido é desconhecido.
    status: STATUS_ANUNCIO_SHOPEE[item.item_status] || 'desconhecido',
    statusExterno: item.item_status || null,
    url: item.item_id ? `https://shopee.com.br/product/${item.shop_id || ''}/${item.item_id}` : null,
    // Sempre em https — ver lib/fotoMarketplace.js. A Shopee costuma
    // devolver https, mas nem toda conta: uma única foto em http bloqueia o
    // quadro inteiro dentro da página, sem erro visível.
    fotoUrl: melhorFoto(...(item.image?.image_url_list || [])),
    categoriaExterna: item.category_id != null ? String(item.category_id) : null,
    tipoAnuncio: item.item_status === 'NORMAL' && item.has_model ? 'com_variacao' : 'simples',
    vendasTotal: item.sold != null ? Number(item.sold) : null,
    visitas: item.views != null ? Number(item.views) : null,
    curtidas: item.likes != null ? Number(item.likes) : null,
    criadoEmPlataforma: item.create_time ? new Date(item.create_time * 1000).toISOString() : null,
    atualizadoEmPlataforma: item.update_time ? new Date(item.update_time * 1000).toISOString() : null,
    variacoes,
    bruto: item,
  };
}

async function buscarAnuncios({ partnerId, partnerKey, accessToken, shopId }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const listados = await listarItemIds(credenciais);
  if (listados.length === 0) return { anuncios: [], falhas: [] };

  const itens = await buscarInfoBaseItens(credenciais, listados.map((l) => l.itemId));
  const anuncios = [];
  const falhas = [];
  for (const item of itens) {
    let variacoes = [];
    try {
      variacoes = await buscarModelsDoItem(credenciais, item.item_id);
    } catch (err) {
      // Sem os models não dá pra saber preço nem estoque desse anúncio. Ele
      // entra assim mesmo (o título e o status valem), mas a falha é
      // devolvida pra tela poder dizer que aquele preço não foi lido.
      falhas.push({ id: String(item.item_id), erro: err.message });
    }
    anuncios.push(mapearAnuncioShopee({ ...item, shop_id: shopId }, variacoes));
  }
  return { anuncios, falhas };
}

// Escrita de volta. Preço e estoque são endpoints SEPARADOS na Shopee, e
// os dois trabalham por model_id — anúncio com variação não aceita um preço
// só. Quando o anúncio não tem variação, a própria Shopee cria um model
// único, e é o model_id dele que vai aqui.
async function atualizarPrecoShopee({ partnerId, partnerKey, accessToken, shopId, itemId, precos }) {
  return chamarDaLoja('/api/v2/product/update_price', {
    partnerId,
    partnerKey,
    accessToken,
    shopId,
    method: 'POST',
    body: {
      item_id: Number(itemId),
      price_list: precos.map((p) => ({ model_id: Number(p.variacaoIdExterna), original_price: Number(p.preco) })),
    },
  });
}

async function atualizarEstoqueShopee({ partnerId, partnerKey, accessToken, shopId, itemId, estoques }) {
  return chamarDaLoja('/api/v2/product/update_stock', {
    partnerId,
    partnerKey,
    accessToken,
    shopId,
    method: 'POST',
    body: {
      item_id: Number(itemId),
      stock_list: estoques.map((e) => ({
        model_id: Number(e.variacaoIdExterna),
        seller_stock: [{ stock: Number(e.estoque) }],
      })),
    },
  });
}

// Só o título/estado do anúncio (update_item aceita os dois; preço e
// estoque vão pelos endpoints acima, de propósito).
async function atualizarItemShopee({ partnerId, partnerKey, accessToken, shopId, itemId, titulo, itemStatus }) {
  const body = { item_id: Number(itemId) };
  if (titulo != null) body.item_name = titulo;
  if (itemStatus != null) body.item_status = itemStatus;
  if (Object.keys(body).length === 1) return null;
  return chamarDaLoja('/api/v2/product/update_item', {
    partnerId, partnerKey, accessToken, shopId, method: 'POST', body,
  });
}

// Estado das campanhas por anúncio. Reaproveita listarCampanhasAds e
// resolverAnunciosDasCampanhas, que já existiam pra métrica diária — aqui
// só se lê o ESTADO (ligada/pausada, orçamento), sem tocar em gasto.
async function buscarStatusCampanhasPorAnuncio({ partnerId, partnerKey, accessToken, shopId }) {
  const porAnuncio = new Map();
  try {
    const campanhas = await listarCampanhasAds({ partnerId, partnerKey, accessToken, shopId });
    const ids = campanhas.map((c) => c.campaign_id).filter(Boolean);
    const anuncioPorCampanha = await resolverAnunciosDasCampanhas(
      { partnerId, partnerKey, accessToken, shopId },
      ids
    );
    for (const c of campanhas) {
      const itemId = anuncioPorCampanha.get(String(c.campaign_id)) || extrairItemIdDaCampanha(c);
      if (!itemId) continue;
      porAnuncio.set(String(itemId), {
        campanhaId: String(c.campaign_id),
        campanhaNome: c.ad_name || c.campaign_name || null,
        status: c.status === 'ongoing' ? 'ativa' : (c.status === 'paused' ? 'pausada' : 'encerrada'),
        statusExterno: c.status || null,
        tipo: c.campaign_type || c.ad_type || null,
        orcamentoDiario: c.daily_budget != null ? Number(c.daily_budget) : null,
        acps: c.roi_target != null ? Number(c.roi_target) : null,
      });
    }
  } catch {
    // Loja sem Ads ou sem permissão de publicidade: a aba segue viva.
  }
  return porAnuncio;
}

// ===========================================================================
// PROMOÇÕES (aba Marketplace › Promoções, 06/09/2026)
// ===========================================================================
// A Shopee tem CINCO mecânicas de promoção, cada uma com seu próprio conjunto
// de endpoints e seu próprio contador de id:
//
//   /discount/*         desconto de loja por período   → tipo 'desconto'
//   /shop_flash_sale/*  oferta relâmpago com horário   → tipo 'relampago'
//   /bundle_deal/*      leve N pague M                 → tipo 'combo'
//   /add_on_deal/*      produto extra com desconto     → tipo 'brinde_adicional'
//   /voucher/*          cupom da loja                  → tipo 'cupom'
//
// Todos os horários da Shopee são UNIX em SEGUNDOS. Converter com
// `new Date(x)` (milissegundos) devolve 1970 — erro silencioso que faria toda
// promoção parecer encerrada. Por isso as duas funções abaixo existem e são
// as ÚNICAS que fazem essa conversão neste bloco.

function deUnix(segundos) {
  const n = Number(segundos);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000);
}

function paraUnix(valor) {
  if (valor == null) return null;
  const d = valor instanceof Date ? valor : new Date(valor);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

// Situação da promoção. Fora do mapa vira 'desconhecido', nunca um chute:
// mostrar "encerrada" numa promoção que a Shopee chamou de outra coisa faria
// o dono deixar de mexer numa promoção que está no ar.
const STATUS_PROMOCAO_SHOPEE = {
  upcoming: 'agendada',
  ongoing: 'ativa',
  expired: 'encerrada',
  deleted: 'inativa',
};

function statusPromocaoShopee(bruto) {
  if (!bruto) return 'desconhecido';
  return STATUS_PROMOCAO_SHOPEE[String(bruto).toLowerCase()] || 'desconhecido';
}

// A relâmpago não usa texto: a Shopee devolve um número.
// 1 = habilitada (vai ao ar / no ar), 2 = desabilitada pela loja,
// 3 = rejeitada/encerrada pelo sistema.
const STATUS_RELAMPAGO_SHOPEE = { 1: 'ativa', 2: 'inativa', 3: 'encerrada' };

// ---------------------------------------------------------------------------
// Desconto de loja
// ---------------------------------------------------------------------------
async function listarDescontosShopee(credenciais) {
  const encontrados = [];
  // A Shopee separa por situação e NÃO aceita "all" junto de paginação
  // confiável em toda região — varrer as três é o único jeito de não perder
  // a promoção agendada, que é justamente a que interessa mexer.
  for (const situacao of ['upcoming', 'ongoing', 'expired']) {
    let pagina = 1;
    for (let volta = 0; volta < 40; volta += 1) {
      const data = await chamarDaLoja('/api/v2/discount/get_discount_list', {
        ...credenciais,
        query: { discount_status: situacao, page_no: String(pagina), page_size: '100' },
      });
      const lista = data.response?.discount_list || [];
      encontrados.push(...lista);
      if (!data.response?.more || lista.length === 0) break;
      pagina += 1;
    }
  }
  // Uma promoção pode aparecer em duas varreduras se virar de situação no
  // meio da leitura. Deduplica pelo id, ficando com a leitura mais recente.
  const porId = new Map();
  for (const d of encontrados) porId.set(String(d.discount_id), d);
  return [...porId.values()];
}

async function buscarItensDescontoShopee(credenciais, discountId) {
  const itens = [];
  let cabecalho = null;
  let pagina = 1;
  for (let volta = 0; volta < 50; volta += 1) {
    const data = await chamarDaLoja('/api/v2/discount/get_discount', {
      ...credenciais,
      query: { discount_id: String(discountId), page_no: String(pagina), page_size: '50' },
    });
    const r = data.response || {};
    if (!cabecalho) cabecalho = r;
    itens.push(...(r.item_list || []));
    if (!r.more) break;
    pagina += 1;
  }
  return { cabecalho: cabecalho || {}, itens };
}

// Achata item + variações no formato único da aba de Promoções.
//
// Regra de preço, e ela importa: quando o anúncio TEM variação, a Shopee
// devolve item_original_price = 0 e o preço de verdade fica em cada model.
// Tratar esse 0 como preço faria a tela mostrar "desconto de 100%". Por isso
// um item com model_list vira uma linha POR VARIAÇÃO, e nunca uma linha só.
function achatarItensDesconto(itens) {
  const linhas = [];
  for (const item of itens || []) {
    const models = item.model_list || [];
    if (models.length > 0) {
      for (const m of models) {
        linhas.push({
          anuncioIdExterno: String(item.item_id),
          variacaoIdExterna: String(m.model_id ?? ''),
          precoOriginal: m.model_original_price != null ? Number(m.model_original_price) : null,
          precoPromocional: m.model_promotion_price != null ? Number(m.model_promotion_price) : null,
          descontoPct: null, // a Shopee manda preços, não percentual
          estoquePromocional: m.model_promotion_stock != null ? Number(m.model_promotion_stock) : null,
          limitePorCompra: item.purchase_limit != null ? Number(item.purchase_limit) : null,
          statusItem: null,
          statusItemExterno: null,
          motivoRecusa: null,
        });
      }
      continue;
    }
    linhas.push({
      anuncioIdExterno: String(item.item_id),
      variacaoIdExterna: '',
      precoOriginal: item.item_original_price != null ? Number(item.item_original_price) : null,
      precoPromocional: item.item_promotion_price != null ? Number(item.item_promotion_price) : null,
      descontoPct: null,
      estoquePromocional: item.item_promotion_stock != null ? Number(item.item_promotion_stock) : null,
      limitePorCompra: item.purchase_limit != null ? Number(item.purchase_limit) : null,
      statusItem: null,
      statusItemExterno: null,
      motivoRecusa: null,
    });
  }
  return linhas;
}

// ---------------------------------------------------------------------------
// Relâmpago da loja
// ---------------------------------------------------------------------------
// `type` do get_shop_flash_sale_list: 1 = futuras, 2 = no ar, 3 = encerradas.
async function listarRelampagosShopee(credenciais) {
  const encontrados = [];
  for (const tipo of [1, 2, 3]) {
    let deslocamento = 0;
    for (let volta = 0; volta < 40; volta += 1) {
      const data = await chamarDaLoja('/api/v2/shop_flash_sale/get_shop_flash_sale_list', {
        ...credenciais,
        query: { type: String(tipo), offset: String(deslocamento), limit: '100' },
      });
      const lista = data.response?.flash_sale_list || [];
      encontrados.push(...lista);
      if (lista.length < 100) break;
      deslocamento += lista.length;
    }
  }
  const porId = new Map();
  for (const f of encontrados) porId.set(String(f.flash_sale_id), f);
  return [...porId.values()];
}

async function buscarItensRelampagoShopee(credenciais, flashSaleId) {
  const itens = [];
  let deslocamento = 0;
  for (let volta = 0; volta < 50; volta += 1) {
    const data = await chamarDaLoja('/api/v2/shop_flash_sale/get_shop_flash_sale_items', {
      ...credenciais,
      query: { flash_sale_id: String(flashSaleId), offset: String(deslocamento), limit: '50' },
    });
    const lista = data.response?.models || data.response?.item_info || [];
    itens.push(...lista);
    if (lista.length < 50) break;
    deslocamento += lista.length;
  }
  return itens.map((m) => ({
    anuncioIdExterno: String(m.item_id),
    variacaoIdExterna: String(m.model_id ?? ''),
    precoOriginal: m.original_price != null ? Number(m.original_price) : null,
    precoPromocional: m.input_promotion_price != null ? Number(m.input_promotion_price) : null,
    descontoPct: null,
    estoquePromocional: m.campaign_stock != null ? Number(m.campaign_stock) : null,
    limitePorCompra: m.purchase_limit != null ? Number(m.purchase_limit) : null,
    // status do item na relâmpago: 1 = habilitado, 2 = desabilitado,
    // 3 = rejeitado pela Shopee (o reject_reason diz por quê).
    statusItem: m.status === 1 ? 'ativo' : (m.status === 2 ? 'inativo' : (m.status === 3 ? 'recusado' : null)),
    statusItemExterno: m.status != null ? String(m.status) : null,
    motivoRecusa: m.reject_reason || null,
  }));
}

// Os critérios que a Shopee exige de um item pra ele poder entrar em
// relâmpago (nota mínima, desconto mínimo e máximo, estoque reservado
// mínimo…). É o que deixa a prévia dizer "esse aqui a Shopee vai recusar"
// ANTES de mandar 40 anúncios e receber 40 erros.
async function buscarCriteriosRelampagoShopee(credenciais) {
  const data = await chamarDaLoja('/api/v2/shop_flash_sale/get_item_criteria', { ...credenciais });
  return data.response || {};
}

// Horários disponíveis pra relâmpago numa janela. A Shopee só aceita
// relâmpago em faixas fixas — criar uma "às 14h32" não existe.
async function buscarHorariosRelampagoShopee(credenciais, { inicio, fim }) {
  const data = await chamarDaLoja('/api/v2/shop_flash_sale/get_time_slot_id', {
    ...credenciais,
    query: { start_time: String(paraUnix(inicio)), end_time: String(paraUnix(fim)) },
  });
  return (data.response || []).map((t) => ({
    timeslotId: t.timeslot_id,
    inicioEm: deUnix(t.start_time),
    fimEm: deUnix(t.end_time),
  }));
}

// ---------------------------------------------------------------------------
// Leitura completa das promoções de uma loja
// ---------------------------------------------------------------------------
// O detalhe dos itens só é buscado pras promoções que ainda dá pra mexer
// (agendada ou no ar). Uma loja com dois anos de histórico tem centenas de
// promoções encerradas, e buscar item por item de todas elas levaria a
// varredura a milhares de chamadas — sem que ninguém possa fazer nada com o
// resultado. O cabeçalho da encerrada continua sendo gravado.
function podeMexer(status) {
  return status === 'agendada' || status === 'ativa';
}

async function buscarPromocoes({ partnerId, partnerKey, accessToken, shopId }) {
  const credenciais = { partnerId, partnerKey, accessToken, shopId };
  const promocoes = [];
  const falhas = [];

  // --- descontos ---
  try {
    for (const d of await listarDescontosShopee(credenciais)) {
      const status = statusPromocaoShopee(d.status);
      let itens = [];
      let itensTotal = null;
      if (podeMexer(status)) {
        try {
          const detalhe = await buscarItensDescontoShopee(credenciais, d.discount_id);
          itens = achatarItensDesconto(detalhe.itens);
          itensTotal = itens.length;
        } catch (err) {
          // Falhar ao ler os itens NÃO descarta a promoção: ela aparece na
          // tela com a contagem em branco e o aviso de leitura incompleta.
          falhas.push(`desconto ${d.discount_id}: ${err.message}`);
        }
      }
      promocoes.push({
        promocaoIdExterno: String(d.discount_id),
        tipo: 'desconto',
        tipoExterno: 'discount',
        nome: d.discount_name || null,
        status,
        statusExterno: d.status || null,
        inicioEm: deUnix(d.start_time),
        fimEm: deUnix(d.end_time),
        itens,
        itensTotal,
        bruto: d,
      });
    }
  } catch (err) {
    falhas.push(`descontos: ${err.message}`);
  }

  // --- relâmpagos ---
  try {
    for (const f of await listarRelampagosShopee(credenciais)) {
      const status = STATUS_RELAMPAGO_SHOPEE[f.status] || 'desconhecido';
      let itens = [];
      let itensTotal = f.item_count != null ? Number(f.item_count) : null;
      if (podeMexer(status)) {
        try {
          itens = await buscarItensRelampagoShopee(credenciais, f.flash_sale_id);
          if (itensTotal == null) itensTotal = itens.length;
        } catch (err) {
          falhas.push(`relâmpago ${f.flash_sale_id}: ${err.message}`);
        }
      }
      promocoes.push({
        promocaoIdExterno: String(f.flash_sale_id),
        tipo: 'relampago',
        tipoExterno: 'shop_flash_sale',
        // A relâmpago não tem nome próprio na Shopee — ela é identificada
        // pelo horário. Montar o rótulo aqui evita uma coluna vazia na tela.
        nome: f.start_time ? `Relâmpago ${deUnix(f.start_time)?.toLocaleString('pt-BR') || ''}`.trim() : 'Relâmpago',
        status,
        statusExterno: f.status != null ? String(f.status) : null,
        inicioEm: deUnix(f.start_time),
        fimEm: deUnix(f.end_time),
        itens,
        itensTotal,
        bruto: f,
      });
    }
  } catch (err) {
    falhas.push(`relâmpagos: ${err.message}`);
  }

  // --- combos (leve N pague M) ---
  try {
    let pagina = 1;
    for (let volta = 0; volta < 40; volta += 1) {
      const data = await chamarDaLoja('/api/v2/bundle_deal/get_bundle_deal_list', {
        ...credenciais,
        query: { page_no: String(pagina), page_size: '100', time_status: '4' },
      });
      const lista = data.response?.bundle_deal_list || [];
      for (const b of lista) {
        promocoes.push({
          promocaoIdExterno: String(b.bundle_deal_id),
          tipo: 'combo',
          tipoExterno: 'bundle_deal',
          nome: b.name || null,
          status: statusPromocaoShopee(b.status) === 'desconhecido'
            ? janelaParaStatus(deUnix(b.start_time), deUnix(b.end_time))
            : statusPromocaoShopee(b.status),
          statusExterno: b.status != null ? String(b.status) : null,
          inicioEm: deUnix(b.start_time),
          fimEm: deUnix(b.end_time),
          itens: [],
          itensTotal: null,
          bruto: b,
        });
      }
      if (!data.response?.more || lista.length === 0) break;
      pagina += 1;
    }
  } catch (err) {
    falhas.push(`combos: ${err.message}`);
  }

  // --- cupons ---
  try {
    for (const situacao of ['upcoming', 'ongoing']) {
      let pagina = 1;
      for (let volta = 0; volta < 20; volta += 1) {
        const data = await chamarDaLoja('/api/v2/voucher/get_voucher_list', {
          ...credenciais,
          query: { status: situacao, page_no: String(pagina), page_size: '100' },
        });
        const lista = data.response?.voucher_list || [];
        for (const v of lista) {
          promocoes.push({
            promocaoIdExterno: String(v.voucher_id),
            tipo: 'cupom',
            tipoExterno: 'voucher',
            nome: v.voucher_name || v.voucher_code || null,
            status: statusPromocaoShopee(situacao),
            statusExterno: situacao,
            inicioEm: deUnix(v.start_time),
            fimEm: deUnix(v.end_time),
            itens: [],
            itensTotal: null,
            bruto: v,
          });
        }
        if (!data.response?.more || lista.length === 0) break;
        pagina += 1;
      }
    }
  } catch (err) {
    falhas.push(`cupons: ${err.message}`);
  }

  return { promocoes, falhas };
}

// Situação deduzida da janela, usada SÓ quando a plataforma não mandou
// situação nenhuma (é o caso do combo em algumas regiões). Comparar duas
// datas que a própria plataforma mandou não é inventar dado — mas o
// resultado fica marcado como deduzido no statusExterno de quem chama.
function janelaParaStatus(inicio, fim) {
  const agora = Date.now();
  if (inicio && agora < inicio.getTime()) return 'agendada';
  if (fim && agora > fim.getTime()) return 'encerrada';
  if (inicio || fim) return 'ativa';
  return 'desconhecido';
}

// ---------------------------------------------------------------------------
// Escrita: desconto de loja
// ---------------------------------------------------------------------------
async function criarDescontoShopee({ partnerId, partnerKey, accessToken, shopId, nome, inicio, fim }) {
  const data = await chamarDaLoja('/api/v2/discount/add_discount', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST',
    body: {
      discount_name: nome,
      start_time: paraUnix(inicio),
      end_time: paraUnix(fim),
    },
  });
  return String(data.response?.discount_id ?? '');
}

// A Shopee aceita no máximo 50 itens por chamada — o corte é feito aqui e não
// em quem chama, pra não existirem dois lugares que precisam lembrar disso.
function emLotesDe(lista, tamanho) {
  const lotes = [];
  for (let i = 0; i < lista.length; i += tamanho) lotes.push(lista.slice(i, i + tamanho));
  return lotes;
}

// Agrupa as linhas achatadas (uma por variação) de volta no formato que a
// Shopee espera: um item, com a lista de models dentro.
function agruparPorItem(linhas) {
  const porItem = new Map();
  for (const l of linhas) {
    const chave = String(l.anuncioIdExterno);
    if (!porItem.has(chave)) {
      porItem.set(chave, {
        item_id: Number(chave),
        purchase_limit: l.limitePorCompra != null ? Number(l.limitePorCompra) : 0,
        model_list: [],
      });
    }
    const alvo = porItem.get(chave);
    if (l.variacaoIdExterna) {
      const model = {
        model_id: Number(l.variacaoIdExterna),
        model_promotion_price: Number(l.precoPromocional),
      };
      if (l.estoquePromocional != null) model.model_promotion_stock = Number(l.estoquePromocional);
      alvo.model_list.push(model);
    } else {
      alvo.item_promotion_price = Number(l.precoPromocional);
      if (l.estoquePromocional != null) alvo.item_promotion_stock = Number(l.estoquePromocional);
    }
  }
  // A Shopee recusa model_list vazio num item sem variação.
  return [...porItem.values()].map((i) => (i.model_list.length === 0 ? { ...i, model_list: undefined } : i));
}

// Devolve as falhas POR ITEM que a Shopee reportou. Elas vêm num error_list
// dentro de uma resposta 200 — ou seja, a chamada "deu certo" e mesmo assim
// metade dos itens pode ter sido recusada. Ignorar isso faria a tela dizer
// "40 anúncios adicionados" quando só 12 entraram.
function falhasDoErrorList(data) {
  return (data.response?.error_list || []).map((e) => ({
    anuncioIdExterno: e.item_id != null ? String(e.item_id) : null,
    variacaoIdExterna: e.model_id != null ? String(e.model_id) : '',
    erro: e.fail_message || e.fail_error || 'recusado pela Shopee',
  }));
}

async function adicionarItensDescontoShopee({ partnerId, partnerKey, accessToken, shopId, discountId, itens }) {
  const falhas = [];
  let adicionados = 0;
  for (const lote of emLotesDe(agruparPorItem(itens), 50)) {
    const data = await chamarDaLoja('/api/v2/discount/add_discount_item', {
      partnerId, partnerKey, accessToken, shopId,
      method: 'POST',
      body: { discount_id: Number(discountId), item_list: lote },
    });
    adicionados += Number(data.response?.count || 0);
    falhas.push(...falhasDoErrorList(data));
  }
  return { adicionados, falhas };
}

async function atualizarItensDescontoShopee({ partnerId, partnerKey, accessToken, shopId, discountId, itens }) {
  const falhas = [];
  let alterados = 0;
  for (const lote of emLotesDe(agruparPorItem(itens), 50)) {
    const data = await chamarDaLoja('/api/v2/discount/update_discount_item', {
      partnerId, partnerKey, accessToken, shopId,
      method: 'POST',
      // O update não aceita estoque promocional (a própria doc diz que pra
      // mudar estoque é preciso remover e readicionar) — mandar assim mesmo
      // faria a Shopee recusar o lote inteiro.
      body: {
        discount_id: Number(discountId),
        item_list: lote.map(({ item_promotion_stock, model_list, ...i }) => ({
          ...i,
          model_list: model_list?.map(({ model_promotion_stock, ...m }) => m),
        })),
      },
    });
    alterados += Number(data.response?.count || 0);
    falhas.push(...falhasDoErrorList(data));
  }
  return { alterados, falhas };
}

async function removerItemDescontoShopee({ partnerId, partnerKey, accessToken, shopId, discountId, itemId, modelId }) {
  const body = { discount_id: Number(discountId), item_id: Number(itemId) };
  if (modelId) body.model_id = Number(modelId);
  const data = await chamarDaLoja('/api/v2/discount/delete_discount_item', {
    partnerId, partnerKey, accessToken, shopId, method: 'POST', body,
  });
  return { falhas: falhasDoErrorList(data) };
}

async function atualizarDescontoShopee({ partnerId, partnerKey, accessToken, shopId, discountId, nome, inicio, fim }) {
  const body = { discount_id: Number(discountId) };
  if (nome != null) body.discount_name = nome;
  if (inicio != null) body.start_time = paraUnix(inicio);
  if (fim != null) body.end_time = paraUnix(fim);
  await chamarDaLoja('/api/v2/discount/update_discount', {
    partnerId, partnerKey, accessToken, shopId, method: 'POST', body,
  });
}

// Encerrar ≠ apagar. Encerrar tira do ar uma promoção QUE JÁ COMEÇOU e o
// histórico dela continua existindo na Shopee; apagar só funciona em
// promoção que ainda não começou. A aba oferece as duas com nomes diferentes
// em vez de escolher uma por conta própria.
async function encerrarDescontoShopee({ partnerId, partnerKey, accessToken, shopId, discountId }) {
  await chamarDaLoja('/api/v2/discount/end_discount', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST', body: { discount_id: Number(discountId) },
  });
}

async function apagarDescontoShopee({ partnerId, partnerKey, accessToken, shopId, discountId }) {
  await chamarDaLoja('/api/v2/discount/delete_discount', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST', body: { discount_id: Number(discountId) },
  });
}

// ---------------------------------------------------------------------------
// Escrita: relâmpago
// ---------------------------------------------------------------------------
async function criarRelampagoShopee({ partnerId, partnerKey, accessToken, shopId, timeslotId }) {
  const data = await chamarDaLoja('/api/v2/shop_flash_sale/create_shop_flash_sale', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST', body: { timeslot_id: Number(timeslotId) },
  });
  return String(data.response?.flash_sale_id ?? '');
}

// A relâmpago exige estoque reservado por variação — não é opcional como no
// desconto. Um item sem estoque informado é recusado pela Shopee com uma
// mensagem que não diz isso claramente, então a checagem é feita aqui.
function itensRelampagoParaCorpo(itens) {
  const porItem = new Map();
  for (const l of itens) {
    const chave = String(l.anuncioIdExterno);
    if (!porItem.has(chave)) {
      porItem.set(chave, {
        item_id: Number(chave),
        purchase_limit: l.limitePorCompra != null ? Number(l.limitePorCompra) : 0,
        models: [],
      });
    }
    const alvo = porItem.get(chave);
    if (l.variacaoIdExterna) {
      alvo.models.push({
        model_id: Number(l.variacaoIdExterna),
        input_promo_price: Number(l.precoPromocional),
        stock: Number(l.estoquePromocional),
      });
    } else {
      alvo.item_input_promo_price = Number(l.precoPromocional);
      alvo.item_stock = Number(l.estoquePromocional);
    }
  }
  return [...porItem.values()].map((i) => (i.models.length === 0 ? { ...i, models: undefined } : i));
}

function falhasRelampago(data) {
  return (data.response?.failed_items || []).map((e) => ({
    anuncioIdExterno: e.item_id != null ? String(e.item_id) : null,
    variacaoIdExterna: e.model_id != null ? String(e.model_id) : '',
    erro: e.err_msg || `código ${e.err_code}`,
  }));
}

async function adicionarItensRelampagoShopee({ partnerId, partnerKey, accessToken, shopId, flashSaleId, itens }) {
  const falhas = [];
  for (const lote of emLotesDe(itensRelampagoParaCorpo(itens), 50)) {
    const data = await chamarDaLoja('/api/v2/shop_flash_sale/add_shop_flash_sale_items', {
      partnerId, partnerKey, accessToken, shopId,
      method: 'POST', body: { flash_sale_id: Number(flashSaleId), items: lote },
    });
    falhas.push(...falhasRelampago(data));
  }
  return { falhas };
}

async function atualizarItensRelampagoShopee({ partnerId, partnerKey, accessToken, shopId, flashSaleId, itens }) {
  const falhas = [];
  for (const lote of emLotesDe(itensRelampagoParaCorpo(itens), 50)) {
    const data = await chamarDaLoja('/api/v2/shop_flash_sale/update_shop_flash_sale_items', {
      partnerId, partnerKey, accessToken, shopId,
      method: 'POST', body: { flash_sale_id: Number(flashSaleId), items: lote },
    });
    falhas.push(...falhasRelampago(data));
  }
  return { falhas };
}

async function removerItensRelampagoShopee({ partnerId, partnerKey, accessToken, shopId, flashSaleId, itemIds }) {
  const data = await chamarDaLoja('/api/v2/shop_flash_sale/delete_shop_flash_sale_items', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST',
    body: { flash_sale_id: Number(flashSaleId), item_ids: itemIds.map(Number) },
  });
  return { falhas: falhasRelampago(data) };
}

// status: 1 habilita a relâmpago, 2 desabilita.
async function situacaoRelampagoShopee({ partnerId, partnerKey, accessToken, shopId, flashSaleId, ativar }) {
  await chamarDaLoja('/api/v2/shop_flash_sale/update_shop_flash_sale', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST', body: { flash_sale_id: Number(flashSaleId), status: ativar ? 1 : 2 },
  });
}

async function apagarRelampagoShopee({ partnerId, partnerKey, accessToken, shopId, flashSaleId }) {
  await chamarDaLoja('/api/v2/shop_flash_sale/delete_shop_flash_sale', {
    partnerId, partnerKey, accessToken, shopId,
    method: 'POST', body: { flash_sale_id: Number(flashSaleId) },
  });
}


// ===========================================================================
// FULFILLMENT — o FBS da Shopee (aba Marketplace › Full, 11/09/2026)
// ===========================================================================
// A Shopee não tem uma API de "estoque no armazém" separada como o Mercado
// Livre: o saldo do armazém dela vem DENTRO da própria resposta de item, em
// `stock_info_v2.shopee_stock` — uma linha por armazém. `seller_stock` é o
// oposto: o que está com o vendedor.
//
// Consequência que a tela declara por escrito: na Shopee o Full é lido no
// nível do ANÚNCIO, não da variação. O saldo por variação existe (mora em
// `model.stock_info_v2`), mas só na resposta de variações, que a varredura de
// Anúncios não guarda — e pedi-la de novo item a item custaria uma chamada
// por anúncio a cada leitura. Preferimos ler menos e dizer o que se está
// lendo a inventar um rateio por cor (REGRA 2).

function somaEstoqueShopee(lista) {
  if (!Array.isArray(lista) || lista.length === 0) return null;
  return lista.reduce((soma, l) => soma + (Number(l?.stock ?? l?.quantity ?? 0) || 0), 0);
}

// O item está no FBS? Está se houver QUALQUER saldo declarado em armazém da
// Shopee. Ausência da chave é "não é FBS"; presença com zero é "é FBS e está
// zerado" — que são coisas diferentes e a tela mostra diferente.
function ehFullShopee(item) {
  const armazens = item?.stock_info_v2?.shopee_stock;
  return Array.isArray(armazens) && armazens.length > 0;
}

function saldoFullShopee(item) {
  const armazens = item?.stock_info_v2?.shopee_stock;
  const disponivel = somaEstoqueShopee(armazens);
  const reservado = item?.stock_info_v2?.summary_info?.total_reserved_stock;
  return {
    inventoryId: null,
    disponivel,
    // "Reservado" na Shopee é pedido pago e ainda não despachado — não é peça
    // avariada. Vai para indisponível porque é o que ele é: não vendável de
    // novo.
    indisponivel: reservado != null ? Number(reservado) : null,
    total: disponivel != null ? disponivel + (Number(reservado) || 0) : null,
    // A Shopee não separa "a caminho do armazém" na resposta de item.
    // NULO, e não zero: zero afirmaria que não há nada a caminho.
    emTransito: null,
    detalhe: item?.stock_info_v2 || null,
  };
}

module.exports = {
  // Fulfillment (aba Full, 11/09/2026)
  ehFullShopee,
  saldoFullShopee,
  buildAuthorizeUrl,
  trocarCodigoPorToken,
  renovarToken,
  buscarInfoLoja,
  buscarAnuncios,
  buscarPromocoes,
  // Funções puras exportadas para o teste automatizado (server/scripts/
  // teste-promocoes.js). São o miolo das decisões que quebram em silêncio:
  // achatar variação, reagrupar item e ler falha vinda dentro de um 200.
  achatarItensDesconto,
  agruparPorItem,
  itensRelampagoParaCorpo,
  falhasDoErrorList,
  statusPromocaoShopee,
  deUnix,
  paraUnix,
  buscarCriteriosRelampagoShopee,
  buscarHorariosRelampagoShopee,
  criarDescontoShopee,
  adicionarItensDescontoShopee,
  atualizarItensDescontoShopee,
  removerItemDescontoShopee,
  atualizarDescontoShopee,
  encerrarDescontoShopee,
  apagarDescontoShopee,
  criarRelampagoShopee,
  adicionarItensRelampagoShopee,
  atualizarItensRelampagoShopee,
  removerItensRelampagoShopee,
  situacaoRelampagoShopee,
  apagarRelampagoShopee,
  buscarModelsDoItem,
  atualizarPrecoShopee,
  atualizarEstoqueShopee,
  atualizarItemShopee,
  buscarStatusCampanhasPorAnuncio,
  buscarPedidos,
  buscarPedidoPorId,
  buscarStatusPedidos,
  buscarIdsPedidosCancelados,
  buscarEscrowEmLote,
  buscarEscrowPorPedido,
  extrairOrderIncome,
  extrairLiberacaoEscrow,
  calcularTaxaMarketplaceDoEscrow,
  mapearPedido,
  buscarDevolucoes,
  buscarCampanhasAds,
  buscarMetricasAnunciosPorDia,
  resolverAnunciosDasCampanhas,
  buscarSaldoAds,
  buscarDesempenhoLoja,
  buscarAvaliacoesLoja,
  dataPedidoBrasil,
  buscarExtratoCarteira,
  mapearTransacaoCarteira,
  // Expedição (28/09/2026)
  buscarEnviosPedidos,
  buscarDadosNotaComprador,
  buscarDadosEtiqueta,
};
