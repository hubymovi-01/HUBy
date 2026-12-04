// services/mp-split.js
// ============================================================================
// SPLIT DE PAGAMENTOS — MERCADO PAGO (modelo marketplace 1:1)
// Cada motorista conecta a própria conta Mercado Pago ao HUBy (OAuth).
// No Pix da corrida, o Mercado Pago divide na hora:
//   - a comissão da HUBy (application_fee) cai na conta da HUBy
//   - o restante cai direto na conta Mercado Pago do motorista
// Variáveis no Render:
//   MP_CLIENT_ID, MP_CLIENT_SECRET       → da aplicação "Marketplace" no painel do Mercado Pago
//   MP_OAUTH_REDIRECT                     → https://huby.onrender.com/api/mp-oauth/retorno
//   MP_SPLIT_ATIVO=true                   → liga o split nas corridas por Pix
//   MP_SPLIT_OBRIGATORIO=true             → motorista só fica online com o Mercado Pago conectado
// ============================================================================
import crypto from 'crypto';
import { sql, JWT_SECRET } from '../db.js';
import { lerTarifasDoBanco } from '../routes/admin.routes.js';

const CLIENT_ID = process.env.MP_CLIENT_ID || '';
const CLIENT_SECRET = process.env.MP_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.MP_OAUTH_REDIRECT || 'https://huby.onrender.com/api/mp-oauth/retorno';

export const SPLIT_CONFIGURADO = Boolean(CLIENT_ID && CLIENT_SECRET);
export const SPLIT_ATIVO = SPLIT_CONFIGURADO && process.env.MP_SPLIT_ATIVO === 'true';
export const SPLIT_OBRIGATORIO = SPLIT_CONFIGURADO && process.env.MP_SPLIT_OBRIGATORIO === 'true';

// ---------------- Criptografia dos tokens (AES-256-GCM) ----------------
const CHAVE = crypto
  .createHash('sha256')
  .update(String(process.env.MP_TOKENS_KEY || `${JWT_SECRET}::huby-mp-tokens`))
  .digest();

function cifrar(texto) {
  if (!texto) return null;
  const iv = crypto.randomBytes(12);
  const cifra = crypto.createCipheriv('aes-256-gcm', CHAVE, iv);
  const dados = Buffer.concat([cifra.update(String(texto), 'utf8'), cifra.final()]);
  const tag = cifra.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${dados.toString('base64')}`;
}

function decifrar(pacote) {
  try {
    const [iv, tag, dados] = String(pacote || '').split('.');
    if (!iv || !tag || !dados) return null;
    const decifra = crypto.createDecipheriv('aes-256-gcm', CHAVE, Buffer.from(iv, 'base64'));
    decifra.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decifra.update(Buffer.from(dados, 'base64')), decifra.final()]).toString('utf8');
  } catch (e) {
    return null;
  }
}

// ---------------- Estrutura no banco ----------------
async function garantirColunas() {
  try {
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS mp_user_id TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS mp_access_token_enc TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS mp_refresh_token_enc TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS mp_token_expira_em TIMESTAMP WITH TIME ZONE;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS mp_conectado_em TIMESTAMP WITH TIME ZONE;`;
  } catch (e) {
    console.warn('[split] Aviso ao preparar colunas:', e.message);
  }
}
garantirColunas();

// A tabela cobrancas_pix é criada pela carteira; as colunas do split entram na primeira cobrança
async function garantirColunasCobranca() {
  try {
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS split_mp BOOLEAN DEFAULT FALSE;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS split_motorista_id TEXT;`;
    await sql`ALTER TABLE cobrancas_pix ADD COLUMN IF NOT EXISTS split_comissao NUMERIC(10,2);`;
  } catch (e) {
    console.warn('[split] Aviso ao preparar cobrancas_pix:', e.message);
  }
}

// ---------------- Link de conexão (OAuth) ----------------
// O "state" leva o id do motorista assinado, para ninguém conectar a conta em nome de outro.
function assinar(texto) {
  return crypto.createHmac('sha256', CHAVE).update(texto).digest('base64url');
}

export function gerarLinkConexao(motoristaId) {
  if (!SPLIT_CONFIGURADO) return null;
  const corpo = Buffer.from(JSON.stringify({ m: String(motoristaId), e: Date.now() + 15 * 60 * 1000 })).toString('base64url');
  const state = `${corpo}.${assinar(corpo)}`;
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    platform_id: 'mp',
    state,
    redirect_uri: REDIRECT_URI
  });
  return `https://auth.mercadopago.com.br/authorization?${params.toString()}`;
}

export function lerState(state) {
  const [corpo, assinatura] = String(state || '').split('.');
  if (!corpo || !assinatura) return null;
  const esperado = assinar(corpo);
  if (esperado.length !== assinatura.length ||
      !crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(assinatura))) return null;
  try {
    const dados = JSON.parse(Buffer.from(corpo, 'base64url').toString('utf8'));
    if (!dados?.m || Date.now() > Number(dados.e)) return null;
    return { motoristaId: String(dados.m) };
  } catch (e) {
    return null;
  }
}

async function pedirToken(campos) {
  const corpo = new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...campos });
  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 15000);
  try {
    const resp = await fetch('https://api.mercadopago.com/oauth/token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: corpo.toString(),
      signal: controle.signal
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok || !dados.access_token) {
      console.warn('[split] Mercado Pago recusou o token:', resp.status, dados?.message || dados?.error || '');
      return null;
    }
    return dados;
  } finally {
    clearTimeout(timer);
  }
}

async function salvarTokens(motoristaId, dados) {
  const expira = new Date(Date.now() + Number(dados.expires_in || 15552000) * 1000);
  await sql`
    UPDATE motoristas
    SET mp_user_id = ${String(dados.user_id || '')},
        mp_access_token_enc = ${cifrar(dados.access_token)},
        mp_refresh_token_enc = ${cifrar(dados.refresh_token)},
        mp_token_expira_em = ${expira},
        mp_conectado_em = COALESCE(mp_conectado_em, CURRENT_TIMESTAMP)
    WHERE id::text = ${String(motoristaId)}::text;
  `;
}

export async function concluirConexao(code, state) {
  const alvo = lerState(state);
  if (!alvo) return { ok: false, erro: 'Link expirado ou inválido. Volte ao app e toque em "Conectar Mercado Pago" de novo.' };
  if (!/^[A-Za-z0-9_-]{6,300}$/.test(String(code || ''))) return { ok: false, erro: 'Autorização inválida.' };

  const dados = await pedirToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: REDIRECT_URI, state: String(state) });
  if (!dados) return { ok: false, erro: 'Não foi possível concluir a conexão com o Mercado Pago. Tente de novo.' };

  // Uma conta Mercado Pago só pode estar ligada a um motorista
  const usado = await sql`
    SELECT id FROM motoristas
    WHERE mp_user_id = ${String(dados.user_id)} AND id::text <> ${alvo.motoristaId}
    LIMIT 1;
  `;
  if (usado.length) return { ok: false, erro: 'Esta conta Mercado Pago já está conectada a outro motorista.' };

  await salvarTokens(alvo.motoristaId, dados);
  return { ok: true, motoristaId: alvo.motoristaId };
}

export async function desconectarMercadoPago(motoristaId) {
  await sql`
    UPDATE motoristas
    SET mp_user_id = NULL, mp_access_token_enc = NULL, mp_refresh_token_enc = NULL,
        mp_token_expira_em = NULL, mp_conectado_em = NULL
    WHERE id::text = ${String(motoristaId)}::text;
  `;
}

// Token válido do motorista (renova sozinho se faltar menos de 30 dias)
export async function obterTokenMotorista(motoristaId) {
  if (!SPLIT_CONFIGURADO || !motoristaId) return null;
  const [m] = await sql`
    SELECT id, mp_access_token_enc, mp_refresh_token_enc, mp_token_expira_em
    FROM motoristas
    WHERE id::text = ${String(motoristaId)}::text OR usuario_id::text = ${String(motoristaId)}::text
    LIMIT 1;
  `;
  if (!m?.mp_access_token_enc) return null;

  const expira = m.mp_token_expira_em ? new Date(m.mp_token_expira_em).getTime() : 0;
  if (expira && expira - Date.now() > 30 * 24 * 60 * 60 * 1000) {
    return decifrar(m.mp_access_token_enc);
  }

  const refresh = decifrar(m.mp_refresh_token_enc);
  if (refresh) {
    const novo = await pedirToken({ grant_type: 'refresh_token', refresh_token: refresh });
    if (novo) {
      await salvarTokens(m.id, novo);
      return novo.access_token;
    }
  }
  // Ainda dentro da validade: usa o atual mesmo sem renovar
  return expira > Date.now() ? decifrar(m.mp_access_token_enc) : null;
}

export async function statusConexao(motoristaId) {
  const [m] = await sql`
    SELECT mp_user_id, mp_token_expira_em, mp_conectado_em
    FROM motoristas
    WHERE id::text = ${String(motoristaId)}::text
    LIMIT 1;
  `;
  const conectado = Boolean(m?.mp_user_id) && (!m?.mp_token_expira_em || new Date(m.mp_token_expira_em) > new Date());
  return {
    configurado: SPLIT_CONFIGURADO,
    ativo: SPLIT_ATIVO,
    obrigatorio: SPLIT_OBRIGATORIO,
    conectado,
    conectado_em: m?.mp_conectado_em || null
  };
}

// ---------------- Comissão da corrida ----------------
function nivelPorMetricas(totalCorridas, avaliacaoMedia, tarifas) {
  const niveis = tarifas?.niveis_motorista || {};
  const corridas = Number(totalCorridas || 0);
  const nota = Number(avaliacaoMedia ?? 5.0);
  if (corridas >= Number(niveis.ouro?.corridas_min ?? 150) && nota >= Number(niveis.ouro?.nota_min ?? 4.9)) return 'ouro';
  if (corridas >= Number(niveis.prata?.corridas_min ?? 50) && nota >= Number(niveis.prata?.nota_min ?? 4.8)) return 'prata';
  return 'bronze';
}

async function comissaoDaCorrida(motoristaId, valorTotal) {
  const tarifas = await lerTarifasDoBanco().catch(() => ({}));
  const [m] = await sql`
    SELECT total_corridas, avaliacao_media FROM motoristas
    WHERE id::text = ${String(motoristaId)}::text OR usuario_id::text = ${String(motoristaId)}::text
    LIMIT 1;
  `;
  const nivel = nivelPorMetricas(m?.total_corridas, m?.avaliacao_media, tarifas);
  const niveis = tarifas?.niveis_motorista || {};
  const pct = nivel === 'ouro' ? Number(niveis.ouro?.taxa_huby ?? 10)
    : nivel === 'prata' ? Number(niveis.prata?.taxa_huby ?? 12)
      : Number(niveis.bronze?.taxa_huby ?? tarifas?.taxa_plataforma ?? 15);
  return Number(((Number(valorTotal) * pct) / 100).toFixed(2));
}

// ---------------- Pix da corrida com split ----------------
// Devolve { usarSplit:false } quando o split não se aplica (fluxo antigo continua),
// { erro } quando é obrigatório e o motorista não está conectado,
// ou { usarSplit:true, accessToken, applicationFee } para criar o Pix na conta do motorista.
export async function prepararPixCorrida(motoristaId, valorTotal) {
  if (!SPLIT_ATIVO || !motoristaId) return { usarSplit: false };

  const accessToken = await obterTokenMotorista(motoristaId);
  if (!accessToken) {
    if (SPLIT_OBRIGATORIO) {
      return { erro: 'O motorista ainda não conectou a conta Mercado Pago. Pague em dinheiro ou maquininha.' };
    }
    return { usarSplit: false };
  }

  const applicationFee = await comissaoDaCorrida(motoristaId, valorTotal);
  return { usarSplit: true, accessToken, applicationFee };
}

export async function marcarCobrancaSplit(txid, motoristaId, comissao) {
  try {
    await garantirColunasCobranca();
    await sql`
      UPDATE cobrancas_pix
      SET split_mp = TRUE, split_motorista_id = ${String(motoristaId)}, split_comissao = ${comissao}
      WHERE txid = ${String(txid)} OR transacao_id = ${String(txid)};
    `;
  } catch (e) {
    console.warn('[split] Falha ao marcar cobrança:', e.message);
  }
}

// Consulta um pagamento criado na conta do motorista (o token da HUBy não enxerga)
export async function consultarPagamentoSplit(txid) {
  try {
    const [c] = await sql`
      SELECT split_motorista_id FROM cobrancas_pix
      WHERE (txid = ${String(txid)} OR transacao_id = ${String(txid)}) AND split_mp = TRUE
      LIMIT 1;
    `;
    if (!c?.split_motorista_id) return null;
    const token = await obterTokenMotorista(c.split_motorista_id);
    if (!token) return null;
    const resp = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(String(txid))}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (e) {
    return null;
  }
}

export async function cobrancaEhSplit(pedidoId) {
  try {
    const [c] = await sql`
      SELECT split_comissao FROM cobrancas_pix
      WHERE pedido_id = ${String(pedidoId)} AND split_mp = TRUE
      ORDER BY id DESC
      LIMIT 1;
    `;
    return c ? { comissao: Number(c.split_comissao || 0) } : null;
  } catch (e) {
    return null;
  }
}

// Renova sozinho, 1x por dia, os tokens que vencem em menos de 30 dias
async function rotinaRenovacao() {
  if (!SPLIT_CONFIGURADO) return;
  try {
    const vencendo = await sql`
      SELECT id FROM motoristas
      WHERE mp_refresh_token_enc IS NOT NULL
        AND mp_token_expira_em < NOW() + INTERVAL '30 days'
        AND mp_token_expira_em > NOW()
      LIMIT 50;
    `;
    for (const m of vencendo) await obterTokenMotorista(m.id);
  } catch (e) {
    console.warn('[split] Falha na renovação automática:', e.message);
  }
}
setTimeout(rotinaRenovacao, 5 * 60 * 1000).unref();
setInterval(rotinaRenovacao, 24 * 60 * 60 * 1000).unref();