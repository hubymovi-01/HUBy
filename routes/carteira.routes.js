// routes/carteira.routes.js - Carteira Digital, Pix Mercado Pago (Corridas + Banners Patrocinadores) & Saques HUBy + Clube Pro
import express from 'express';
import crypto from 'crypto';
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { sql } from '../db.js';
import { autenticarToken } from './pedidos.routes.js';
import { lerTarifasDoBanco, extrairObjetoJSONB } from './admin.routes.js';
import { avisarCorrida, avisarAdmins } from '../services/salas-socket.js';
import { prepararPixCorrida, marcarCobrancaSplit, consultarPagamentoSplit, cobrancaEhSplit } from '../services/mp-split.js';

const router = express.Router();
const EM_PRODUCAO = process.env.NODE_ENV === 'production';

// Saque automático: só liga com SAQUE_AUTOMATICO=true no Render.
// SAQUE_AUTOMATICO_LIMITE = valor máximo (R$) enviado sem revisão do admin.
const SAQUE_AUTOMATICO = process.env.SAQUE_AUTOMATICO === 'true';
const SAQUE_AUTOMATICO_LIMITE = Number(process.env.SAQUE_AUTOMATICO_LIMITE || 100);

function calcularNivelPorMetricas(totalCorridas, avaliacaoMedia, tarifas) {
  const niveis = tarifas?.niveis_motorista || {};
  const corridas = Number(totalCorridas || 0);
  const nota = Number(avaliacaoMedia ?? 5.0);

  const minOuroCorr = Number(niveis.ouro?.corridas_min ?? 150);
  const minOuroNota = Number(niveis.ouro?.nota_min ?? 4.9);
  const minPrataCorr = Number(niveis.prata?.corridas_min ?? 50);
  const minPrataNota = Number(niveis.prata?.nota_min ?? 4.8);

  if (corridas >= minOuroCorr && nota >= minOuroNota) return 'ouro';
  if (corridas >= minPrataCorr && nota >= minPrataNota) return 'prata';
  return 'bronze';
}

function obterTaxaDoNivel(nivel, tarifas) {
  const niveis = tarifas?.niveis_motorista || {};
  const n = String(nivel || 'bronze').toLowerCase();
  if (n === 'ouro') return Number(niveis.ouro?.taxa_huby ?? 10);
  if (n === 'prata') return Number(niveis.prata?.taxa_huby ?? 12);
  return Number(niveis.bronze?.taxa_huby ?? tarifas?.taxa_plataforma ?? 15);
}

function ehAdmin(req) {
  const role = String(req.usuario?.role || req.usuario?.funcao || '').toLowerCase();
  return role === 'admin' || role === 'administrador';
}

function verificarAdmin(req, res, next) {
  if (!ehAdmin(req)) {
    return res.status(403).json({ erro: 'Acesso restrito à administração.' });
  }
  next();
}

function lerValor(v) {
  const n = Number(String(v ?? '').replace(',', '.'));
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function paraReais(n) {
  return Number(n || 0).toFixed(2).replace('.', ',');
}

function obterIo(req) {
  return req.io || req.app.get('io') || null;
}

function idsDoToken(req) {
  return [req.usuario?.id, req.usuario?.motoristaId].filter(Boolean).map(String);
}

async function buscarMotoristaAutorizado(req, res, idParam, { somenteDono = false } = {}) {
  const motoristas = await sql`
    SELECT id, usuario_id, nome, saldo_carteira, chave_pix_padrao
    FROM motoristas
    WHERE id::text = ${String(idParam)}::text OR usuario_id::text = ${String(idParam)}::text
    LIMIT 1;
  `;

  if (!motoristas.length) {
    res.status(404).json({ erro: 'Motorista parceiro não localizado.' });
    return null;
  }

  const mot = motoristas[0];
  const ids = idsDoToken(req);
  const ehDono = ids.includes(String(mot.id)) || ids.includes(String(mot.usuario_id));

  if (!ehDono && (somenteDono || !ehAdmin(req))) {
    res.status(403).json({ erro: 'Você não tem permissão para acessar esta carteira.' });
    return null;
  }

  return mot;
}

// ============================================================================
// 0. MIGRAÇÃO COMPLETA DE TODAS AS COLUNAS DE CARTEIRA, PIX E SAQUES
// ============================================================================
export async function garantirEstruturaCobrancasPix() {
  try {
    await sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS saldo_carteira NUMERIC(10,2) DEFAULT 0.00;`;
    await sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS cpf VARCHAR(20);`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS saldo_carteira NUMERIC(10,2) DEFAULT 0.00;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS chave_pix_padrao TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS nivel TEXT DEFAULT 'bronze';`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS valor_gorjeta NUMERIC(10,2) DEFAULT 0.00;`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS pix_txid TEXT;`;

    await sql`
      CREATE TABLE IF NOT EXISTS transacoes_carteira (
        id SERIAL PRIMARY KEY,
        usuario_id TEXT NOT NULL,
        tipo_usuario VARCHAR(20) NOT NULL DEFAULT 'cliente',
        tipo_transacao VARCHAR(50) NOT NULL,
        valor NUMERIC(10,2) NOT NULL,
        pedido_id TEXT,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS cobrancas_pix (
        id SERIAL PRIMARY KEY,
        transacao_id VARCHAR(64),
        txid VARCHAR(64),
        pedido_id TEXT,
        usuario_id TEXT,
        valor NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        status VARCHAR(20) DEFAULT 'pendente',
        qr_code TEXT,
        qr_code_base64 TEXT,
        pix_copia_cola TEXT,
        expira_em TIMESTAMP WITH TIME ZONE DEFAULT (CURRENT_TIMESTAMP + INTERVAL '15 minutes'),
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS saques_motoristas (
        id SERIAL PRIMARY KEY,
        motorista_id TEXT NOT NULL,
        motorista_nome TEXT,
        chave_pix TEXT NOT NULL,
        tipo_chave TEXT DEFAULT 'cpf',
        valor NUMERIC(10,2) NOT NULL,
        status TEXT DEFAULT 'pendente',
        comprovante_url TEXT,
        motivo_recusa TEXT,
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        solicitado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        pago_em TIMESTAMP WITH TIME ZONE
      );
    `;

    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS transacao_id VARCHAR(64);`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS txid VARCHAR(64);`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS pedido_id TEXT;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS usuario_id TEXT;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS valor NUMERIC(10,2) DEFAULT 0.00;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'pendente';`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS qr_code TEXT;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS qr_code_base64 TEXT;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS pix_copia_cola TEXT;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS expira_em TIMESTAMP WITH TIME ZONE DEFAULT (CURRENT_TIMESTAMP + INTERVAL '15 minutes');`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;`;

    await sql`ALTER TABLE saques_motoristas ADD COLUMN IF NOT EXISTS comprovante_url TEXT;`;
    await sql`ALTER TABLE saques_motoristas ADD COLUMN IF NOT EXISTS motivo_recusa TEXT;`;
    await sql`ALTER TABLE saques_motoristas ADD COLUMN IF NOT EXISTS solicitado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;`;
    await sql`ALTER TABLE saques_motoristas ADD COLUMN IF NOT EXISTS pago_em TIMESTAMP WITH TIME ZONE;`;
  } catch (err) {
    console.warn('Aviso na migração cobrancas_pix / saques:', err.message);
  }
}
garantirEstruturaCobrancasPix();

export async function obterClienteMercadoPago() {
  try {
    let accessToken = process.env.MP_ACCESS_TOKEN || '';

    if (!accessToken) {
      const config = await sql`
        SELECT valor::text AS valor_txt FROM configuracoes_plataforma
        WHERE chave = 'gateway_mercadopago' LIMIT 1;
      `;
      const gw = extrairObjetoJSONB(config[0]?.valor_txt, {});
      accessToken = gw.access_token || '';
    }

    if (!accessToken) {
      return null;
    }

    const client = new MercadoPagoConfig({ accessToken });
    return { client, payment: new Payment(client), accessToken };
  } catch (err) {
    return null;
  }
}

// ============================================================================
// ATIVAÇÃO DE BANNER DE PATROCINADOR (chamada só depois do valor conferido)
// ============================================================================
export async function ativarBannerPatrocinadorPorReferencia(referencia, txid, io) {
  if (!referencia) return false;
  const match = String(referencia).trim().match(/^banner_(\d+)$/i);
  if (!match) return false;

  const bannerId = Number(match[1]);
  if (!Number.isFinite(bannerId) || bannerId <= 0) return false;

  try {
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS plano TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS valor_pago NUMERIC(10,2) DEFAULT 0.00;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS pix_txid TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS expira_em TIMESTAMP WITH TIME ZONE;`;

    const [atualizado] = await sql`
      UPDATE patrocinadores_banners
      SET ativo = TRUE,
          pix_txid = COALESCE(${txid ? String(txid) : null}, pix_txid),
          expira_em = COALESCE(expira_em, CURRENT_TIMESTAMP + INTERVAL '30 days')
      WHERE id = ${bannerId}
      RETURNING id, nome_empresa, ativo;
    `;

    if (txid) {
      try {
        await sql`
          UPDATE cobrancas_pix
          SET status = 'pago'
          WHERE txid = ${String(txid)} OR transacao_id = ${String(txid)} OR pedido_id = ${`banner_${bannerId}`};
        `;
      } catch (e) {}
    }

    // Banner é público: o aviso vai para todos
    if (atualizado && io) {
      io.emit('patrocinadores_atualizados', { bannerId: atualizado.id, ativo: true });
    }

    return Boolean(atualizado);
  } catch (err) {
    console.error('Erro ao ativar banner patrocinador via PIX:', err.message);
    return false;
  }
}

// ============================================================================
// MOTOR DE TRANSFERÊNCIA PIX (CASH-OUT API MERCADO PAGO)
// ============================================================================
function normalizarTipoChaveMP(tipo, chave) {
  const t = String(tipo || '').toLowerCase().trim();
  const c = String(chave || '').trim();

  if (t === 'email' || c.includes('@')) return { type: 'EMAIL', value: c };
  if (t === 'aleatoria' || t === 'evp' || (c.includes('-') && c.length >= 32)) return { type: 'EVP', value: c };

  const apenasNumeros = c.replace(/\D/g, '');
  if (t === 'telefone' || t === 'celular') {
    const fone = apenasNumeros.startsWith('55') ? `+${apenasNumeros}` : `+55${apenasNumeros}`;
    return { type: 'PHONE', value: fone };
  }
  if (apenasNumeros.length === 14) {
    return { type: 'CNPJ', value: apenasNumeros };
  }
  return { type: 'CPF', value: apenasNumeros };
}

export async function executarTransferenciaPixMercadoPago({ saqueId, valor, chavePix, tipoChave, motoristaNome }) {
  const mp = await obterClienteMercadoPago();
  if (!mp || !mp.accessToken) {
    return { enviado: false, motivo: 'Access Token do Mercado Pago não configurado.' };
  }

  const destino = normalizarTipoChaveMP(tipoChave, chavePix);
  // Chave fixa por saque: se a mesma ordem for repetida, o Mercado Pago não paga duas vezes
  const idempotencyKey = `huby_saque_${saqueId}`;

  try {
    const resp = await fetch('https://api.mercadopago.com/v1/transaction-intents/process', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${mp.accessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        external_reference: `saque_${saqueId}`,
        point_of_interaction: {
          type: 'PIX_TRANSFER'
        },
        transaction: {
          from: { accounts: [{ amount: Number(valor) }] },
          to: {
            accounts: [{
              amount: Number(valor),
              chave_pix: destino.value,
              pix_key_type: destino.type,
              owner: { name: motoristaNome || 'Motorista Parceiro' }
            }]
          },
          total_amount: Number(valor)
        }
      })
    });

    const dados = await resp.json().catch(() => ({}));

    if (resp.ok && (dados.id || dados.status === 'approved' || dados.status === 'processing' || dados.status === 'created')) {
      return {
        enviado: true,
        comprovanteId: String(dados.id || idempotencyKey),
        statusMP: dados.status || 'approved'
      };
    }

    return {
      enviado: false,
      motivo: dados.message || dados.error || `API MP status ${resp.status} (Payouts Pix requer liberação na conta MP).`
    };
  } catch (err) {
    return { enviado: false, motivo: err.message };
  }
}

// ============================================================================
// FUNÇÃO CENTRAL E IDEMPOTENTE QUE LIQUIDA O PEDIDO E APLICA TAXA DO NÍVEL PRO
// ============================================================================
export async function liquidarCorridaPixPorPedidoId(pedidoId, valorPagoMP, txid, io) {
  if (!pedidoId) return null;
  const idLimpo = String(pedidoId).trim();
  const valorPago = Number(valorPagoMP);

  // Sem valor confirmado, nada é liberado
  if (!Number.isFinite(valorPago) || valorPago <= 0) {
    console.warn(`[pix] Valor pago inválido para ${idLimpo}:`, valorPagoMP);
    return null;
  }

  // ---------- BANNER DE PATROCINADOR ----------
  if (idLimpo.startsWith('banner_')) {
    const bannerId = Number(idLimpo.replace('banner_', ''));
    let valorEsperado = 0;
    try {
      const [banner] = await sql`SELECT valor_pago FROM patrocinadores_banners WHERE id = ${bannerId} LIMIT 1;`;
      valorEsperado = Number(banner?.valor_pago || 0);
    } catch (e) {}

    if (valorEsperado <= 0 || valorPago + 0.001 < valorEsperado) {
      console.warn(`[pix] Banner ${bannerId}: pago R$ ${valorPago}, esperado R$ ${valorEsperado}. Não ativado.`);
      return null;
    }
    await ativarBannerPatrocinadorPorReferencia(idLimpo, txid, io);
    return { bannerAtivado: true, referencia: idLimpo };
  }

  // ---------- CORRIDA: confere o valor antes de concluir ----------
  const [pedidoAtual] = await sql`SELECT valor_total FROM pedidos WHERE id::text = ${idLimpo} LIMIT 1;`;
  if (!pedidoAtual) return null;

  const valorCorrida = Number(pedidoAtual.valor_total || 0);
  if (valorPago + 0.001 < valorCorrida) {
    console.warn(`[pix] Pedido ${idLimpo}: pago R$ ${valorPago}, esperado R$ ${valorCorrida}. Não liquidado.`);
    return null;
  }

  const pedidosAtualizados = await sql`
    UPDATE pedidos
    SET status = 'concluido',
        forma_pagamento = 'pix_mp',
        metodo_pgto = 'pix_mp',
        concluido_em = CURRENT_TIMESTAMP
    WHERE id::text = ${idLimpo}
      AND LOWER(COALESCE(status, '')) <> 'concluido'
    RETURNING id, motorista_id, valor_total;
  `;

  if (txid) {
    try {
      await sql`
        UPDATE cobrancas_pix
        SET status = 'pago'
        WHERE txid = ${String(txid)} OR transacao_id = ${String(txid)} OR pedido_id = ${idLimpo};
      `;
    } catch (e) {}
  }

  if (!pedidosAtualizados.length) {
    const jaConcluido = await sql`SELECT id, motorista_id, valor_total, status FROM pedidos WHERE id::text = ${idLimpo} LIMIT 1;`;
    if (jaConcluido.length && String(jaConcluido[0].status).toLowerCase() === 'concluido') {
      const vTotal = Number(jaConcluido[0].valor_total || 0);
      const tarifas = await lerTarifasDoBanco();
      const motInfo = jaConcluido[0].motorista_id
        ? await sql`SELECT total_corridas, avaliacao_media, COALESCE(nivel, 'bronze') AS nivel FROM motoristas WHERE id::text = ${String(jaConcluido[0].motorista_id)}::text LIMIT 1;`
        : [];
      const nivelMot = motInfo[0]
        ? calcularNivelPorMetricas(motInfo[0].total_corridas, motInfo[0].avaliacao_media, tarifas)
        : 'bronze';
      const taxaPct = obterTaxaDoNivel(nivelMot, tarifas);
      const repasse = Number((vTotal * ((100 - taxaPct) / 100)).toFixed(2));
      if (io) {
        const payload = {
          sucesso: true,
          pedidoId: idLimpo,
          status: 'concluido',
          forma_pagamento: 'pix_mp',
          valorFinal: vTotal,
          repasseLiquido: repasse,
          nivelAtual: nivelMot,
          taxaPercentualAplicada: taxaPct
        };
        // Só o passageiro e o motorista da corrida (o aviso geral também vai para os admins)
        avisarCorrida(io, idLimpo, `corrida_finalizada_${idLimpo}`, payload, { admins: false });
        avisarCorrida(io, idLimpo, `pix_confirmado_${idLimpo}`, payload, { admins: false });
        avisarCorrida(io, idLimpo, 'corrida_finalizada', payload);
      }
      return { jaEstavaConcluido: true, valorFinal: vTotal, repasseLiquido: repasse };
    }
    return null;
  }

  const pedido = pedidosAtualizados[0];
  const valorBase = Number(pedido.valor_total || 0);
  const motoristaId = pedido.motorista_id || null;

  // Corrida sem motorista: o valor fica com a plataforma (nunca vai para um motorista aleatório)
  if (!motoristaId) {
    console.warn(`[pix] Pedido ${idLimpo} pago sem motorista vinculado. Verificar no admin.`);
  }

  const tarifas = await lerTarifasDoBanco();
  let nivelAnterior = 'bronze';
  let motDados = null;

  if (motoristaId) {
    const mRows = await sql`
      SELECT id, total_corridas, avaliacao_media, COALESCE(nivel, 'bronze') AS nivel
      FROM motoristas
      WHERE id::text = ${String(motoristaId)}::text
         OR usuario_id::text = ${String(motoristaId)}::text
      LIMIT 1;
    `;
    motDados = mRows[0] || null;
    if (motDados) {
      nivelAnterior = calcularNivelPorMetricas(motDados.total_corridas, motDados.avaliacao_media, tarifas);
    }
  }

  const taxaPct = obterTaxaDoNivel(nivelAnterior, tarifas);
  const taxaPlataforma = Number(((valorBase * taxaPct) / 100).toFixed(2));
  const repasseMotorista = Number((valorBase - taxaPlataforma).toFixed(2));

  let novoSaldoMotorista = null;
  let novoNivel = nivelAnterior;

  if (motoristaId) {
    const novoTotalCorridas = Number(motDados?.total_corridas || 0) + 1;
    novoNivel = calcularNivelPorMetricas(novoTotalCorridas, motDados?.avaliacao_media ?? 5.0, tarifas);

    // Split: o dinheiro do motorista já caiu direto na conta Mercado Pago dele (não vai para a carteira)
    const split = await cobrancaEhSplit(idLimpo);
    const creditoCarteira = split ? 0 : repasseMotorista;

    const motAtualizado = await sql`
      UPDATE motoristas
      SET saldo_carteira = COALESCE(saldo_carteira, 0) + ${creditoCarteira},
          total_corridas = ${novoTotalCorridas},
          nivel = ${novoNivel}
      WHERE id::text = ${String(motoristaId)}::text
         OR usuario_id::text = ${String(motoristaId)}::text
      RETURNING id, saldo_carteira, nivel;
    `;

    novoSaldoMotorista = motAtualizado[0]?.saldo_carteira ?? null;
    const idRealMot = motAtualizado[0]?.id || motoristaId;

    try {
      await sql`
        INSERT INTO transacoes_carteira (usuario_id, tipo_usuario, tipo_transacao, valor, pedido_id)
        VALUES (${String(idRealMot)}, 'motorista', ${split ? 'comissao_split_mp' : 'credito_corrida_pix_mp'}, ${split ? split.comissao : repasseMotorista}, ${idLimpo});
      `;
    } catch (eTrans) {}
  }

  const payloadEvento = {
    sucesso: true,
    pedidoId: idLimpo,
    status: 'concluido',
    forma_pagamento: 'pix_mp',
    valorFinal: valorBase,
    repasseLiquido: repasseMotorista,
    taxaHuby: taxaPlataforma,
    taxaPercentualAplicada: taxaPct,
    nivelAnterior,
    nivelAtual: novoNivel,
    subiuNivel: nivelAnterior !== novoNivel,
    novoSaldoCarteira: novoSaldoMotorista,
    mensagem: `Pix de R$ ${paraReais(valorBase)} confirmado! +R$ ${paraReais(repasseMotorista)} na carteira.`
  };

  if (io) {
    // Só o passageiro e o motorista da corrida (o aviso geral também vai para os admins)
    avisarCorrida(io, idLimpo, `corrida_finalizada_${idLimpo}`, payloadEvento, { admins: false });
    avisarCorrida(io, idLimpo, `pix_confirmado_${idLimpo}`, payloadEvento, { admins: false });
    avisarCorrida(io, idLimpo, 'corrida_finalizada', payloadEvento);
  }

  return payloadEvento;
}

export async function liquidarCobrancaPix(cobrancaId, io) {
  const cobs = await sql`SELECT * FROM cobrancas_pix WHERE id = ${cobrancaId} LIMIT 1;`;
  if (!cobs.length) return null;
  const cobranca = cobs[0];

  if (cobranca.pedido_id) {
    await liquidarCorridaPixPorPedidoId(cobranca.pedido_id, cobranca.valor, cobranca.txid || cobranca.transacao_id, io);
    await sql`UPDATE cobrancas_pix SET status = 'pago' WHERE id = ${cobrancaId};`;
    return { ...cobranca, status: 'pago' };
  }

  const marcada = await sql`
    UPDATE cobrancas_pix
    SET status = 'pago'
    WHERE id = ${cobrancaId} AND status <> 'pago'
    RETURNING *;
  `;
  if (!marcada.length) return { ...cobranca, status: 'pago' };

  const valorPago = Number(cobranca.valor);
  if (cobranca.usuario_id) {
    await sql`
      UPDATE usuarios
      SET saldo_carteira = COALESCE(saldo_carteira, 0) + ${valorPago}
      WHERE id::text = ${String(cobranca.usuario_id)}::text;
    `;
    await sql`
      INSERT INTO transacoes_carteira (usuario_id, tipo_usuario, tipo_transacao, valor)
      VALUES (${String(cobranca.usuario_id)}, 'cliente', 'deposito_pix_mercadopago', ${valorPago});
    `;
  }

  return { ...cobranca, status: 'pago' };
}

// ============================================================================
// 1. CONSULTA DE SALDO E EXTRATO GERAL
// ============================================================================
router.get('/saldo', autenticarToken, async (req, res) => {
  try {
    const usuarioId = req.usuario.id;
    const role = String(req.usuario.role || req.usuario.funcao || '').toLowerCase();

    let saldo = 0;
    if (role === 'motorista') {
      const mot = await sql`
        SELECT saldo_carteira FROM motoristas
        WHERE id::text = ${String(usuarioId)}::text OR usuario_id::text = ${String(usuarioId)}::text
        LIMIT 1;
      `;
      saldo = Number(mot[0]?.saldo_carteira || 0);
    } else {
      const cli = await sql`
        SELECT saldo_carteira FROM usuarios
        WHERE id::text = ${String(usuarioId)}::text
        LIMIT 1;
      `;
      saldo = Number(cli[0]?.saldo_carteira || 0);
    }

    const historico = await sql`
      SELECT id, tipo_transacao, valor, pedido_id, criado_em
      FROM transacoes_carteira
      WHERE usuario_id::text = ${String(usuarioId)}::text
      ORDER BY criado_em DESC
      LIMIT 25;
    `;

    res.json({ saldo, historico });
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao buscar saldo.' });
  }
});

// ============================================================================
// 2. PIX (MERCADO PAGO REAL)
// ============================================================================
router.post('/pix/gerar', autenticarToken, async (req, res) => {
  try {
    const usuarioId = String(req.usuario.id);
    const { valor, pedidoId } = req.body;
    let valorNum = lerValor(valor);
    let motoristaDaCorrida = null;

    if (pedidoId) {
      // Só o passageiro ou o motorista da corrida podem gerar o Pix dela
      const ids = idsDoToken(req);
      const pedido = await sql`
        SELECT valor_total, motorista_id FROM pedidos
        WHERE id::text = ${String(pedidoId)}::text
          AND (cliente_id::text = ANY(${ids}) OR motorista_id::text = ANY(${ids}))
        LIMIT 1;
      `;
      if (!pedido.length) {
        return res.status(404).json({ erro: 'Corrida não localizada.' });
      }
      valorNum = lerValor(pedido[0].valor_total);
      motoristaDaCorrida = pedido[0].motorista_id || null;
    }

    if (!valorNum || valorNum < 0.5) {
      return res.status(400).json({ erro: 'O valor mínimo para geração de Pix é de R$ 0,50.' });
    }

    const userQuery = await sql`
      SELECT nome, email, cpf FROM usuarios WHERE id::text = ${usuarioId}::text LIMIT 1;
    `;
    const dadosUser = userQuery[0] || {};

    const nomeCompleto = String(dadosUser.nome || req.usuario.nome || 'Cliente HUBy').trim();
    const partesNome = nomeCompleto.split(' ');
    const primeiroNome = partesNome[0] || 'Cliente';
    const sobrenome = partesNome.slice(1).join(' ') || 'Passageiro';
    const emailLimpo = String(dadosUser.email || req.usuario.email || 'contato@huby.app.br').trim();
    const cpfLimpo = String(dadosUser.cpf || '').replace(/\D/g, '');

    const mp = await obterClienteMercadoPago();
    if (!mp || !mp.payment) {
      return res.status(500).json({ erro: 'Pagamento Pix indisponível no momento.' });
    }

    const notificationUrl = `${process.env.API_URL || 'https://huby.onrender.com'}/api/carteira/webhook/mercadopago`;

    const payerObj = {
      email: emailLimpo,
      first_name: primeiroNome,
      last_name: sobrenome
    };
    if (cpfLimpo.length === 11) {
      payerObj.identification = { type: 'CPF', number: cpfLimpo };
    }

    const bodyMP = {
      transaction_amount: valorNum,
      description: pedidoId ? `HUBy - Corrida #${pedidoId}` : 'HUBy Mobilidade - Recarga de carteira',
      external_reference: pedidoId ? String(pedidoId) : `recarga_${usuarioId}`,
      payment_method_id: 'pix',
      payer: payerObj,
      notification_url: notificationUrl
    };

    // Split: Pix da corrida criado na conta Mercado Pago do motorista, com a comissão da HUBy
    const split = pedidoId ? await prepararPixCorrida(motoristaDaCorrida, valorNum) : { usarSplit: false };
    if (split.erro) {
      return res.status(409).json({ erro: split.erro });
    }

    let mpRes;
    if (split.usarSplit) {
      const pagamentoMotorista = new Payment(new MercadoPagoConfig({ accessToken: split.accessToken }));
      mpRes = await pagamentoMotorista.create({ body: { ...bodyMP, application_fee: split.applicationFee } });
    } else {
      mpRes = await mp.payment.create({ body: bodyMP });
    }
    const txid = String(mpRes.id);
    const copiaCola = mpRes.point_of_interaction?.transaction_data?.qr_code;
    const qrCodeBase64 = mpRes.point_of_interaction?.transaction_data?.qr_code_base64;
    const qrCodeUrl = qrCodeBase64
      ? `data:image/png;base64,${qrCodeBase64}`
      : `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(copiaCola)}`;
    const expiraEm = new Date(Date.now() + 15 * 60 * 1000);

    try {
      await garantirEstruturaCobrancasPix();
      await sql`
        INSERT INTO cobrancas_pix (txid, transacao_id, usuario_id, pedido_id, valor, status, pix_copia_cola, qr_code, qr_code_base64, expira_em)
        VALUES (${txid}, ${txid}, ${usuarioId}, ${pedidoId ? String(pedidoId) : null}, ${valorNum}, 'pendente', ${copiaCola}, ${copiaCola}, ${qrCodeBase64}, ${expiraEm});
      `;
    } catch (eDb) {
      console.warn('Aviso ao gravar cobrancas_pix:', eDb.message);
    }

    if (split.usarSplit) {
      await marcarCobrancaSplit(txid, motoristaDaCorrida, split.applicationFee);
    }

    return res.json({
      sucesso: true,
      gateway: 'mercadopago',
      txid,
      valor: valorNum,
      copiaCola,
      qrCodeUrl,
      expiraEm
    });
  } catch (err) {
    console.error('Erro na geração do Pix Mercado Pago:', err?.cause || err?.message || err);
    return res.status(500).json({ erro: 'Falha ao gerar o Pix. Tente novamente.' });
  }
});

// ============================================================================
// WEBHOOK DO MERCADO PAGO (CORRIDAS, RECARGAS E BANNERS DE PATROCINADORES)
// ============================================================================
router.post('/webhook/mercadopago', async (req, res) => {
  try {
    const paymentId = String(req.body?.data?.id || req.query['data.id'] || req.query.id || req.body?.id || '');
    if (!paymentId) return res.status(200).send('OK');

    const mp = await obterClienteMercadoPago();
    if (!mp || !mp.payment) return res.status(200).send('OK');

    // Pix de split fica na conta do motorista: consulta com o token dele
    let info = null;
    try {
      info = await mp.payment.get({ id: paymentId });
    } catch (eGet) {
      info = null;
    }
    if (!info?.status) info = await consultarPagamentoSplit(paymentId);
    if (!info) return res.status(200).send('OK');

    if (info.status === 'approved') {
      const io = obterIo(req);
      let refExtraida = info.external_reference || null;
      if (!refExtraida && info.description) {
        const match = String(info.description).match(/#(ped_[A-Za-z0-9_-]+|banner_\d+)/i);
        if (match) refExtraida = match[1];
      }

      if (refExtraida && String(refExtraida).startsWith('banner_')) {
        await liquidarCorridaPixPorPedidoId(refExtraida, info.transaction_amount, paymentId, io);
      } else if (refExtraida && String(refExtraida).startsWith('ped_')) {
        await liquidarCorridaPixPorPedidoId(refExtraida, info.transaction_amount, paymentId, io);
      } else {
        const cobrancas = await sql`
          SELECT * FROM cobrancas_pix
          WHERE txid = ${paymentId} OR transacao_id = ${paymentId}
          LIMIT 1;
        `;
        if (cobrancas.length) {
          await liquidarCobrancaPix(cobrancas[0].id, io);
        }
      }
    }

    return res.status(200).send('OK');
  } catch (err) {
    console.error('Erro no processamento do Webhook MP:', err.message);
    return res.status(200).send('OK');
  }
});

// ============================================================================
// CONSULTA DE STATUS DO PIX EM TEMPO REAL
// ============================================================================
router.get('/pix/status/:txid', autenticarToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const { txid } = req.params;
    const pedidoIdQuery = req.query.pedidoId ? String(req.query.pedidoId).trim() : null;
    const io = obterIo(req);

    let cobranca = null;
    try {
      const cobrancas = await sql`
        SELECT * FROM cobrancas_pix
        WHERE txid = ${String(txid)} OR transacao_id = ${String(txid)}
        LIMIT 1;
      `;
      if (cobrancas.length) cobranca = cobrancas[0];
    } catch (e) {}

    // O pedido vem SEMPRE da cobrança registrada, nunca da URL
    if (cobranca?.pedido_id && pedidoIdQuery && String(cobranca.pedido_id) !== pedidoIdQuery) {
      return res.status(403).json({ erro: 'Este Pix não pertence a esta corrida.' });
    }

    if (cobranca && cobranca.status === 'pago') {
      if (cobranca.pedido_id) {
        await liquidarCorridaPixPorPedidoId(cobranca.pedido_id, cobranca.valor, txid, io);
      }
      return res.json({ txid, status: 'pago', valor: cobranca.valor });
    }

    const mp = await obterClienteMercadoPago();
    if (mp && mp.payment && txid && txid !== 'undefined' && txid !== 'null') {
      try {
        let info = null;
        try {
          info = await mp.payment.get({ id: String(txid) });
        } catch (eGet) {
          info = null;
        }
        if (!info?.status) info = await consultarPagamentoSplit(String(txid));
        if (info && info.status === 'approved') {
          let idAlvo = cobranca?.pedido_id || info.external_reference || null;
          if (!idAlvo && info.description) {
            const match = String(info.description).match(/#(ped_[A-Za-z0-9_-]+|banner_\d+)/i);
            if (match) idAlvo = match[1];
          }

          if (pedidoIdQuery && idAlvo && String(idAlvo) !== pedidoIdQuery) {
            return res.status(403).json({ erro: 'Este Pix não pertence a esta corrida.' });
          }

          if (idAlvo && String(idAlvo).startsWith('banner_')) {
            await liquidarCorridaPixPorPedidoId(idAlvo, info.transaction_amount, txid, io);
          } else if (idAlvo && String(idAlvo).startsWith('ped_')) {
            await liquidarCorridaPixPorPedidoId(idAlvo, info.transaction_amount, txid, io);
          } else if (cobranca) {
            await liquidarCobrancaPix(cobranca.id, io);
          }

          return res.json({
            txid,
            pedido_id: idAlvo,
            valor: info.transaction_amount,
            status: 'pago'
          });
        }

        return res.json({
          txid,
          valor: info?.transaction_amount || cobranca?.valor || 0,
          status: 'pendente'
        });
      } catch (errMP) {
        console.warn('Consulta MP por txid:', errMP.message);
      }
    }

    return res.json({
      txid,
      valor: cobranca?.valor || 0,
      status: cobranca?.status || 'pendente'
    });
  } catch (err) {
    console.error('Erro ao consultar status do Pix:', err);
    res.status(500).json({ erro: 'Falha ao consultar status do Pix.' });
  }
});

// ============================================================================
// 3. CARTEIRA E SAQUES DO MOTORISTA
// ============================================================================
router.get('/motorista/:id', autenticarToken, async (req, res) => {
  try {
    const mot = await buscarMotoristaAutorizado(req, res, req.params.id);
    if (!mot) return;

    const saques = await sql`
      SELECT id, valor, chave_pix, tipo_chave, status, criado_em, pago_em, motivo_recusa, comprovante_url
      FROM saques_motoristas
      WHERE motorista_id::text = ${String(mot.id)}::text
      ORDER BY criado_em DESC
      LIMIT 25;
    `;

    res.json({
      sucesso: true,
      saldo: Number(mot.saldo_carteira || 0),
      chave_pix: mot.chave_pix_padrao || '',
      saques
    });
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao carregar dados bancários do motorista.' });
  }
});

router.post('/motorista/:id/saque', autenticarToken, async (req, res) => {
  const valorNum = lerValor(req.body.valor);
  const chavePix = String(req.body.chave_pix || '').trim();
  const tipoChave = String(req.body.tipo_chave || 'cpf').trim().slice(0, 20);

  if (!valorNum || valorNum <= 0) {
    return res.status(400).json({ erro: 'Informe um valor de saque válido.' });
  }
  if (!chavePix || chavePix.length > 150) {
    return res.status(400).json({ erro: 'A chave Pix para recebimento é obrigatória.' });
  }

  try {
    const mot = await buscarMotoristaAutorizado(req, res, req.params.id, { somenteDono: true });
    if (!mot) return;

    const debitado = await sql`
      UPDATE motoristas
      SET saldo_carteira = saldo_carteira - ${valorNum},
          chave_pix_padrao = ${chavePix}
      WHERE id = ${mot.id} AND COALESCE(saldo_carteira, 0) >= ${valorNum}
      RETURNING saldo_carteira;
    `;

    if (!debitado.length) {
      return res.status(400).json({
        erro: `Saldo insuficiente. Disponível: R$ ${paraReais(mot.saldo_carteira)}`
      });
    }

    const novoSaldo = Number(debitado[0].saldo_carteira);

    try {
      const saque = await sql`
        INSERT INTO saques_motoristas (motorista_id, motorista_nome, chave_pix, tipo_chave, valor, status)
        VALUES (${mot.id}, ${mot.nome}, ${chavePix}, ${tipoChave}, ${valorNum}, 'pendente')
        RETURNING id;
      `;

      const saqueId = saque[0].id;

      await sql`
        INSERT INTO transacoes_carteira (usuario_id, tipo_usuario, tipo_transacao, valor, pedido_id)
        VALUES (${mot.id}, 'motorista', 'solicitacao_saque_pix', ${-valorNum}, ${String(saqueId)});
      `;

      // Envio automático só quando ligado no Render e dentro do limite
      const podeAutomatico = SAQUE_AUTOMATICO && valorNum <= SAQUE_AUTOMATICO_LIMITE;
      const resultadoAuto = podeAutomatico
        ? await executarTransferenciaPixMercadoPago({
            saqueId,
            valor: valorNum,
            chavePix,
            tipoChave,
            motoristaNome: mot.nome
          })
        : { enviado: false, motivo: 'Saque aguardando aprovação do administrador.' };

      const io = obterIo(req);

      if (resultadoAuto.enviado) {
        await sql`
          UPDATE saques_motoristas
          SET status = 'pago',
              comprovante_url = ${resultadoAuto.comprovanteId},
              pago_em = CURRENT_TIMESTAMP
          WHERE id = ${saqueId};
        `;

        if (io) {
          avisarAdmins(io, 'saque_atualizado', { saqueId, status: 'pago', valor: valorNum, motorista: mot.nome });
        }

        return res.json({
          sucesso: true,
          pagoAutomatico: true,
          mensagem: `⚡ Pix de R$ ${paraReais(valorNum)} enviado automaticamente para sua chave ${chavePix}!`,
          novoSaldo,
          saqueId
        });
      }

      // Aviso com a chave Pix: SÓ para os admins (antes ia para todo mundo)
      if (io) {
        avisarAdmins(io, 'novo_saque_solicitado', {
          saqueId,
          motorista_nome: mot.nome,
          valor: valorNum,
          chave_pix: chavePix
        });
      }

      return res.json({
        sucesso: true,
        pagoAutomatico: false,
        mensagem: `Saque de R$ ${paraReais(valorNum)} solicitado! Ele será pago após a conferência da equipe HUBy.`,
        novoSaldo,
        saqueId
      });
    } catch (erroRegistro) {
      await sql`UPDATE motoristas SET saldo_carteira = saldo_carteira + ${valorNum} WHERE id = ${mot.id};`;
      throw erroRegistro;
    }
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ erro: 'Falha ao processar solicitação de saque.' });
    }
  }
});

// ============================================================================
// 4. PAINEL DO ADMINISTRADOR: LIQUIDAÇÃO INDIVIDUAL E EM LOTE
// ============================================================================
router.get('/admin/saques', autenticarToken, verificarAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const saques = await sql`
      SELECT id, motorista_id, motorista_nome, chave_pix, tipo_chave, valor, status,
             COALESCE(criado_em, solicitado_em) AS criado_em, pago_em, motivo_recusa, comprovante_url
      FROM saques_motoristas
      ORDER BY
        CASE WHEN status = 'pendente' THEN 1 ELSE 2 END,
        COALESCE(criado_em, solicitado_em) DESC
      LIMIT 100;
    `;
    res.json(saques);
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao consultar solicitações de saque.' });
  }
});

router.post('/admin/saques/pagar-lote', autenticarToken, verificarAdmin, async (req, res) => {
  if (!SAQUE_AUTOMATICO) {
    return res.status(400).json({
      erro: 'Pagamento automático desligado. Pague cada saque pelo seu banco e marque como pago individualmente.'
    });
  }

  try {
    const pendentes = await sql`
      SELECT * FROM saques_motoristas
      WHERE status = 'pendente'
      ORDER BY id ASC
      LIMIT 100;
    `;

    if (!pendentes.length) {
      return res.json({
        sucesso: true,
        processados: 0,
        enviadosViaApiMP: 0,
        mensagem: 'Não há saques pendentes na fila no momento.'
      });
    }

    let enviadosApi = 0;
    let marcadosPagos = 0;
    let falharam = 0;
    let ultimoAvisoApi = '';

    for (const s of pendentes) {
      const disp = await executarTransferenciaPixMercadoPago({
        saqueId: s.id,
        valor: s.valor,
        chavePix: s.chave_pix,
        tipoChave: s.tipo_chave,
        motoristaNome: s.motorista_nome
      });

      // Pix não saiu: o saque continua pendente (nunca marcar "pago" sem o dinheiro ter ido)
      if (!disp.enviado) {
        falharam++;
        ultimoAvisoApi = disp.motivo;
        continue;
      }

      enviadosApi++;
      const upd = await sql`
        UPDATE saques_motoristas
        SET status = 'pago',
            comprovante_url = ${disp.comprovanteId},
            pago_em = CURRENT_TIMESTAMP
        WHERE id = ${s.id} AND status = 'pendente'
        RETURNING id;
      `;
      if (upd.length) marcadosPagos++;
    }

    const io = obterIo(req);
    if (io) {
      avisarAdmins(io, 'saque_atualizado', { lote: true, total: marcadosPagos });
    }

    return res.json({
      sucesso: true,
      processados: marcadosPagos,
      enviadosViaApiMP: enviadosApi,
      falharam,
      avisoApi: ultimoAvisoApi || null,
      mensagem: falharam > 0
        ? `⚠️ ${marcadosPagos} pago(s). ${falharam} não enviado(s) e continuam pendentes: ${ultimoAvisoApi}`
        : `⚡ ${marcadosPagos} saque(s) pago(s) via Pix com sucesso!`
    });
  } catch (err) {
    console.error('Erro ao processar lote de saques:', err);
    res.status(500).json({ erro: 'Falha ao processar lote de saques.' });
  }
});

router.put('/admin/saques/:id', autenticarToken, verificarAdmin, async (req, res) => {
  const { id } = req.params;
  const { status, motivo_recusa } = req.body;

  if (!['pago', 'recusado'].includes(status)) {
    return res.status(400).json({ erro: 'Status inválido. Escolha "pago" ou "recusado".' });
  }

  try {
    const consulta = await sql`SELECT * FROM saques_motoristas WHERE id = ${id} LIMIT 1;`;
    if (!consulta.length) {
      return res.status(404).json({ erro: 'Solicitação de saque não encontrada.' });
    }
    const saqueAtual = consulta[0];
    if (saqueAtual.status !== 'pendente') {
      return res.status(400).json({ erro: `Este saque já foi finalizado como '${saqueAtual.status}'.` });
    }

    let atualizado;
    let infoTransferencia = null;

    if (status === 'pago') {
      // Com o automático ligado, tenta enviar o Pix; se falhar, NÃO marca como pago.
      // Com o automático desligado, o admin pagou pelo banco e só registra aqui.
      if (SAQUE_AUTOMATICO) {
        infoTransferencia = await executarTransferenciaPixMercadoPago({
          saqueId: saqueAtual.id,
          valor: saqueAtual.valor,
          chavePix: saqueAtual.chave_pix,
          tipoChave: saqueAtual.tipo_chave,
          motoristaNome: saqueAtual.motorista_nome
        });

        if (!infoTransferencia.enviado) {
          return res.status(502).json({
            erro: `O Pix não foi enviado: ${infoTransferencia.motivo}. O saque continua pendente.`
          });
        }
      }

      atualizado = await sql`
        UPDATE saques_motoristas
        SET status = 'pago',
            comprovante_url = ${infoTransferencia?.comprovanteId || 'pago_manual_admin'},
            pago_em = CURRENT_TIMESTAMP
        WHERE id = ${id} AND status = 'pendente'
        RETURNING *;
      `;
    } else {
      const motivo = String(motivo_recusa || 'Dados bancários inconsistentes').slice(0, 200);
      atualizado = await sql`
        UPDATE saques_motoristas
        SET status = 'recusado', motivo_recusa = ${motivo}
        WHERE id = ${id} AND status = 'pendente'
        RETURNING *;
      `;
    }

    if (!atualizado.length) {
      return res.status(400).json({ erro: 'Este saque já foi processado.' });
    }

    const saque = atualizado[0];

    if (status === 'recusado') {
      await sql`
        UPDATE motoristas
        SET saldo_carteira = COALESCE(saldo_carteira, 0) + ${saque.valor}
        WHERE id::text = ${String(saque.motorista_id)}::text;
      `;

      await sql`
        INSERT INTO transacoes_carteira (usuario_id, tipo_usuario, tipo_transacao, valor, pedido_id)
        VALUES (${saque.motorista_id}, 'motorista', 'estorno_saque_recusado', ${saque.valor}, ${String(id)});
      `;
    }

    const io = obterIo(req);
    if (io) {
      avisarAdmins(io, 'saque_atualizado', { saqueId: id, status });
    }

    res.json({
      sucesso: true,
      statusAtualizado: status,
      enviadoAutomaticoMP: Boolean(infoTransferencia?.enviado),
      mensagem: status === 'pago'
        ? (infoTransferencia?.enviado
            ? `⚡ Pix de R$ ${paraReais(saque.valor)} transferido automaticamente via API Mercado Pago!`
            : `✅ Saque #${id} registrado como pago manualmente.`)
        : 'Saque recusado e valor estornado para a carteira do motorista.'
    });
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao atualizar status do saque.' });
  }
});

// ============================================================================
// 5. PAGAMENTO DE CORRIDA PELA CARTEIRA E GORJETAS
// ============================================================================
router.post('/debito-corrida', autenticarToken, async (req, res) => {
  const clienteId = String(req.usuario.id);
  const { pedidoId } = req.body;

  if (!pedidoId) {
    return res.status(400).json({ erro: 'Dados de débito inválidos.' });
  }

  try {
    const reservada = await sql`
      UPDATE pedidos
      SET forma_pagamento = 'carteira'
      WHERE id::text = ${String(pedidoId)}::text
        AND cliente_id::text = ${clienteId}::text
        AND COALESCE(forma_pagamento, '') = ''
      RETURNING id, valor_total;
    `;

    if (!reservada.length) {
      return res.status(409).json({ erro: 'Corrida não encontrada ou já paga.' });
    }

    const valorDebitar = lerValor(reservada[0].valor_total);

    const debitado = await sql`
      UPDATE usuarios
      SET saldo_carteira = saldo_carteira - ${valorDebitar}
      WHERE id::text = ${clienteId}::text AND COALESCE(saldo_carteira, 0) >= ${valorDebitar}
      RETURNING saldo_carteira;
    `;

    if (!debitado.length) {
      await sql`UPDATE pedidos SET forma_pagamento = NULL WHERE id::text = ${String(pedidoId)}::text;`;
      const saldo = await sql`SELECT saldo_carteira FROM usuarios WHERE id::text = ${clienteId}::text LIMIT 1;`;
      return res.status(400).json({
        erro: `Saldo insuficiente na carteira. Saldo atual: R$ ${paraReais(saldo[0]?.saldo_carteira)}`
      });
    }

    await sql`
      INSERT INTO transacoes_carteira (usuario_id, tipo_usuario, tipo_transacao, valor, pedido_id)
      VALUES (${clienteId}, 'cliente', 'pagamento_corrida', ${-valorDebitar}, ${String(pedidoId)});
    `;

    res.json({
      sucesso: true,
      mensagem: 'Valor debitado com sucesso da carteira digital.',
      valorDebitado: valorDebitar,
      novoSaldo: Number(debitado[0].saldo_carteira)
    });
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao debitar saldo.' });
  }
});

router.post('/gorjeta', autenticarToken, async (req, res) => {
  const clienteId = String(req.usuario.id);
  const { pedidoId } = req.body;
  const gorjetaNum = lerValor(req.body.valorGorjeta);

  if (!pedidoId || !gorjetaNum || gorjetaNum <= 0) {
    return res.status(400).json({ erro: 'Dados de gorjeta inválidos.' });
  }

  try {
    const pedido = await sql`
      SELECT id, motorista_id FROM pedidos
      WHERE id::text = ${String(pedidoId)}::text
        AND cliente_id::text = ${clienteId}::text
        AND status = 'concluido'
      LIMIT 1;
    `;

    if (!pedido.length) {
      return res.status(404).json({ erro: 'Viagem concluída não localizada.' });
    }

    const motoristaId = pedido[0].motorista_id;
    if (!motoristaId) {
      return res.status(400).json({ erro: 'Motorista não vinculado à viagem.' });
    }

    const debitado = await sql`
      UPDATE usuarios
      SET saldo_carteira = saldo_carteira - ${gorjetaNum}
      WHERE id::text = ${clienteId}::text AND COALESCE(saldo_carteira, 0) >= ${gorjetaNum}
      RETURNING saldo_carteira;
    `;

    if (!debitado.length) {
      return res.status(400).json({ erro: 'Saldo insuficiente na carteira para enviar gorjeta.' });
    }

    try {
      await sql`UPDATE motoristas SET saldo_carteira = COALESCE(saldo_carteira, 0) + ${gorjetaNum} WHERE id::text = ${String(motoristaId)}::text;`;
      await sql`UPDATE pedidos SET valor_gorjeta = COALESCE(valor_gorjeta, 0) + ${gorjetaNum} WHERE id::text = ${String(pedidoId)}::text;`;

      await sql`
        INSERT INTO transacoes_carteira (usuario_id, tipo_usuario, tipo_transacao, valor, pedido_id)
        VALUES
          (${clienteId}, 'cliente', 'gorjeta_paga', ${-gorjetaNum}, ${String(pedidoId)}),
          (${String(motoristaId)}, 'motorista', 'gorjeta_recebida', ${gorjetaNum}, ${String(pedidoId)});
      `;
    } catch (erroRepasse) {
      await sql`UPDATE usuarios SET saldo_carteira = saldo_carteira + ${gorjetaNum} WHERE id::text = ${clienteId}::text;`;
      throw erroRepasse;
    }

    res.json({ sucesso: true, mensagem: 'Gorjeta enviada com sucesso!' });
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao processar gorjeta.' });
  }
});

export default router;