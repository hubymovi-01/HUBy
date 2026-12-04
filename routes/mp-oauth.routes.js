// routes/mp-oauth.routes.js
// ============================================================================
// CONEXÃO DA CONTA MERCADO PAGO DO MOTORISTA (split de pagamentos)
//   GET  /api/mp-oauth/status        → o motorista vê se está conectado
//   GET  /api/mp-oauth/link          → link da página de autorização do Mercado Pago
//   POST /api/mp-oauth/desconectar   → remove a conexão
//   GET  /api/mp-oauth/retorno       → o Mercado Pago volta aqui depois do "Autorizar"
// ============================================================================
import express from 'express';
import jwt from 'jsonwebtoken';
import { sql, JWT_SECRET } from '../db.js';
import { autenticarToken } from './pedidos.routes.js';
import {
  SPLIT_CONFIGURADO,
  SPLIT_OBRIGATORIO,
  gerarLinkConexao,
  concluirConexao,
  desconectarMercadoPago,
  statusConexao
} from '../services/mp-split.js';

const router = express.Router();

async function motoristaDoUsuario(usuario) {
  const ids = [usuario?.id, usuario?.motoristaId]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(String);
  if (!ids.length) return null;
  const rows = await sql`
    SELECT id, status_online, mp_user_id, mp_token_expira_em
    FROM motoristas
    WHERE id::text = ANY(${ids}) OR usuario_id::text = ANY(${ids})
    LIMIT 1;
  `;
  return rows[0] || null;
}

router.get('/status', autenticarToken, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const mot = await motoristaDoUsuario(req.usuario);
    if (!mot) return res.status(403).json({ erro: 'Acesso restrito a motoristas.' });
    res.json(await statusConexao(mot.id));
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao consultar a conexão.' });
  }
});

router.get('/link', autenticarToken, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const mot = await motoristaDoUsuario(req.usuario);
    if (!mot) return res.status(403).json({ erro: 'Acesso restrito a motoristas.' });
    const url = gerarLinkConexao(mot.id);
    if (!url) return res.status(503).json({ erro: 'A conexão com o Mercado Pago ainda não está disponível.' });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao gerar o link.' });
  }
});

router.post('/desconectar', autenticarToken, async (req, res) => {
  try {
    const mot = await motoristaDoUsuario(req.usuario);
    if (!mot) return res.status(403).json({ erro: 'Acesso restrito a motoristas.' });
    if (SPLIT_OBRIGATORIO && mot.status_online) {
      return res.status(409).json({ erro: 'Fique offline antes de desconectar o Mercado Pago.' });
    }
    await desconectarMercadoPago(mot.id);
    res.json({ sucesso: true });
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao desconectar.' });
  }
});

function paginaRetorno(ok, mensagem) {
  const cor = ok ? '#10B981' : '#F87171';
  const icone = ok ? '✅' : '⚠️';
  const titulo = ok ? 'Mercado Pago conectado!' : 'Não foi possível conectar';
  const texto = String(mensagem).replace(/[<>&"]/g, '');
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>HUBy • ${titulo}</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070B14;color:#F1F5F9;font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;">
<div style="max-width:420px;text-align:center;background:#111827;border:1px solid rgba(255,255,255,.08);border-radius:20px;padding:32px 24px;">
<div style="font-size:48px;margin-bottom:10px;">${icone}</div>
<h1 style="font-size:22px;margin:0 0 10px;color:${cor};">${titulo}</h1>
<p style="color:#94A3B8;font-size:15px;line-height:1.5;margin:0 0 22px;">${texto}</p>
<a href="https://hubymovi-01.github.io/HUBy/motorista.html" style="display:inline-block;background:#10B981;color:#02261C;font-weight:800;text-decoration:none;padding:13px 22px;border-radius:12px;">Voltar para o HUBy</a>
</div></body></html>`;
}

router.get('/retorno', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.query.error) {
      return res.status(400).send(paginaRetorno(false, 'Você não autorizou a conexão. Volte ao app e tente de novo quando quiser.'));
    }
    const resultado = await concluirConexao(req.query.code, req.query.state);
    if (!resultado.ok) return res.status(400).send(paginaRetorno(false, resultado.erro));
    return res.send(paginaRetorno(true, 'Agora o valor das corridas pagas por Pix cai direto na sua conta Mercado Pago. Pode voltar ao app do HUBy.'));
  } catch (err) {
    console.error('[split] Erro no retorno do OAuth:', err.message);
    return res.status(500).send(paginaRetorno(false, 'Erro inesperado. Tente de novo em alguns minutos.'));
  }
});

// Trava: com MP_SPLIT_OBRIGATORIO=true, o motorista só fica online com o Mercado Pago conectado
export async function exigirMercadoPagoParaFicarOnline(req, res, next) {
  try {
    if (!SPLIT_CONFIGURADO || !SPLIT_OBRIGATORIO) return next();

    const cabecalho = String(req.headers.authorization || '');
    const token = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7) : '';
    if (!token) return next();

    let usuario;
    try {
      usuario = jwt.verify(token, JWT_SECRET);
    } catch (e) {
      return next();
    }

    const mot = await motoristaDoUsuario(usuario);
    if (!mot) return next();

    const pedido = req.body?.online;
    const vaiFicarOnline = typeof pedido === 'boolean' ? pedido : !mot.status_online;
    if (!vaiFicarOnline) return next();

    const conectado = Boolean(mot.mp_user_id) &&
      (!mot.mp_token_expira_em || new Date(mot.mp_token_expira_em) > new Date());
    if (conectado) return next();

    return res.status(403).json({
      erro: 'Conecte sua conta Mercado Pago para ficar online. É por ela que você recebe as corridas pagas por Pix.',
      precisaMercadoPago: true,
      online: false
    });
  } catch (err) {
    return next();
  }
}

export default router;