// services/verificacao-motorista.js
// ============================================================================
// VERIFICAÇÃO AUTOMÁTICA DE DOCUMENTOS DO MOTORISTA (IA Gemini)
// A IA lê a foto da CNH e do CRLV e devolve os dados. Quem decide é o código
// abaixo, com regras fixas (a IA só lê, não aprova sozinha):
//   - nome e CPF da CNH iguais aos do cadastro
//   - CNH dentro da validade
//   - categoria certa: A para moto/flash, B ou superior para carro/picape
//   - observação EAR (exerce atividade remunerada), exigida pela Lei 13.640
//   - placa do CRLV igual à do cadastro e licenciamento em dia
// Resultado: 'aprovado' (entra direto), 'recusado' (motorista corrige e reenvia)
// ou 'revisar' (caso raro e duvidoso, fica pendente).
// ============================================================================
import { sql } from '../db.js';

const MODELOS_GEMINI = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];
// Para não exigir EAR, crie no Render: EXIGIR_EAR_CNH=false
const EXIGIR_EAR = String(process.env.EXIGIR_EAR_CNH || 'true').toLowerCase() !== 'false';

const PROMPT = `Você é um verificador de documentos brasileiros de trânsito.
Receberá duas imagens: a PRIMEIRA é a CNH do motorista e a SEGUNDA é o CRLV (documento do veículo).
Leia com atenção e responda SOMENTE com um JSON neste formato exato:
{
  "cnh": {
    "eh_cnh": true ou false,
    "legivel": true ou false,
    "nome": "nome completo como está na CNH",
    "cpf": "somente números",
    "registro": "número de registro da CNH, somente números",
    "categoria": "ex.: A, B, AB, AC, AD, AE, C, D, E",
    "validade": "AAAA-MM-DD",
    "observacoes": "texto do campo observações",
    "exerce_atividade_remunerada": true ou false,
    "suspeita_adulteracao": true ou false,
    "motivo_suspeita": "texto curto ou vazio"
  },
  "crlv": {
    "eh_crlv": true ou false,
    "legivel": true ou false,
    "placa": "placa sem traço",
    "exercicio": ano do licenciamento como número,
    "suspeita_adulteracao": true ou false
  }
}
Regras: se não conseguir ler um campo, use "" (ou null para números). "exerce_atividade_remunerada" é true
apenas se aparecer "EAR" ou "EXERCE ATIVIDADE REMUNERADA". Marque "suspeita_adulteracao" se houver sinais
de montagem, edição, texto sobreposto, fontes diferentes ou se for foto de tela/print em vez do documento.
Não invente dados.`;

async function garantirColunas() {
  try {
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS verificacao_ia TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS verificacao_ia_em TIMESTAMP WITH TIME ZONE;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS motivo_recusa TEXT;`;
  } catch (e) {
    console.warn('Aviso ao preparar colunas de verificação IA:', e.message);
  }
}
garantirColunas();

function separarImagem(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
  if (!m) return null;
  return { mimeType: m[1].toLowerCase().replace('jpg', 'jpeg'), data: m[2] };
}

function lerJSON(texto) {
  const limpo = String(texto || '').replace(/```json|```/gi, '').trim();
  try {
    return JSON.parse(limpo);
  } catch (e) {
    const m = limpo.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch (err) { return null; }
    }
    return null;
  }
}

async function lerDocumentosComIA(fotoCnh, fotoCrlv) {
  const apiKey = process.env.GEMINI_API_KEY;
  const cnh = separarImagem(fotoCnh);
  const crlv = separarImagem(fotoCrlv);
  if (!apiKey || !cnh || !crlv) return null;

  const inicio = Date.now();
  for (const modelo of MODELOS_GEMINI) {
    // No máximo ~35s no total, para o cadastro não ficar esperando demais
    const restante = 35000 - (Date.now() - inicio);
    if (restante < 5000) break;
    const controle = new AbortController();
    const timer = setTimeout(() => controle.abort(), restante);
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: controle.signal,
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: PROMPT },
              { inline_data: { mime_type: cnh.mimeType, data: cnh.data } },
              { inline_data: { mime_type: crlv.mimeType, data: crlv.data } }
            ]
          }],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 900,
            responseMimeType: 'application/json',
            ...(modelo.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {})
          }
        })
      });
      if (!resp.ok) continue;
      const dados = await resp.json().catch(() => null);
      const texto = dados?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const json = lerJSON(texto);
      if (json?.cnh && json?.crlv) return json;
    } catch (e) {
      console.warn(`[verificação IA] ${modelo} falhou:`, e.message);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

const normalizarNome = (txt) => String(txt || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();

function nomesConferem(nomeCadastro, nomeCnh) {
  const a = normalizarNome(nomeCadastro).split(' ').filter((p) => p.length > 2);
  const b = normalizarNome(nomeCnh).split(' ').filter((p) => p.length > 2);
  if (!a.length || !b.length) return false;
  // Primeiro e último nome precisam bater, e a maioria dos nomes também
  if (a[0] !== b[0] || a[a.length - 1] !== b[b.length - 1]) return false;
  const iguais = a.filter((p) => b.includes(p)).length;
  return iguais / a.length >= 0.6;
}

function dataValida(txt) {
  const m = String(txt || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
  return Number.isNaN(d.getTime()) ? null : d;
}

function categoriaServe(categoriaCnh, categoriaVeiculo) {
  const cat = String(categoriaCnh || '').toUpperCase().replace(/[^A-E]/g, '');
  if (!cat) return false;
  const ehMoto = ['moto', 'flash_moto'].includes(String(categoriaVeiculo));
  if (ehMoto) return cat.includes('A');
  return /[BCDE]/.test(cat);
}

/**
 * Analisa CNH + CRLV e decide.
 * @returns {{ decisao: 'aprovado'|'recusado'|'revisar'|'erro', motivos: string[], mensagem: string, leitura: object|null }}
 */
export async function verificarDocumentosMotoristaIA({ nome, cpf, cnhNumero, categoria, placa, fotoCnh, fotoCrlv }) {
  const leitura = await lerDocumentosComIA(fotoCnh, fotoCrlv);
  if (!leitura) {
    return {
      decisao: 'erro',
      motivos: ['A análise automática não respondeu agora.'],
      mensagem: 'Recebemos seus documentos. A análise automática será concluída em alguns minutos.',
      leitura: null
    };
  }

  const c = leitura.cnh || {};
  const v = leitura.crlv || {};
  const recusas = [];
  const duvidas = [];

  // ---------- CNH ----------
  if (!c.eh_cnh) recusas.push('A primeira foto não parece ser uma CNH. Envie a foto da sua CNH (frente aberta ou CNH digital).');
  else if (!c.legivel) recusas.push('A foto da CNH está ilegível. Envie uma foto nítida, com boa luz e sem reflexo.');
  else {
    if (!nomesConferem(nome, c.nome)) recusas.push('O nome na CNH não confere com o nome do cadastro.');

    const cpfCnh = String(c.cpf || '').replace(/\D/g, '');
    if (cpfCnh.length === 11 && cpfCnh !== String(cpf || '')) recusas.push('O CPF da CNH não confere com o CPF do cadastro.');
    if (cpfCnh.length !== 11) duvidas.push('CPF da CNH não pôde ser lido.');

    const registro = String(c.registro || '').replace(/\D/g, '');
    if (registro.length === 11 && registro !== String(cnhNumero || '')) recusas.push('O número da CNH digitado não confere com o da foto.');

    const validade = dataValida(c.validade);
    const hoje = new Date();
    hoje.setHours(0, 0, 0, 0);
    if (!validade) duvidas.push('Validade da CNH não pôde ser lida.');
    else if (validade < hoje) recusas.push('Sua CNH está vencida. Renove antes de se cadastrar.');

    if (!categoriaServe(c.categoria, categoria)) {
      recusas.push(['moto', 'flash_moto'].includes(String(categoria))
        ? 'Para dirigir moto na HUBy, a CNH precisa ter categoria A.'
        : 'Para dirigir carro na HUBy, a CNH precisa ter categoria B ou superior.');
    }

    if (EXIGIR_EAR && !c.exerce_atividade_remunerada) {
      recusas.push('Sua CNH precisa ter a observação EAR (Exerce Atividade Remunerada). Você pode incluir no Detran.');
    }

    if (c.suspeita_adulteracao) duvidas.push(`Possível adulteração na CNH${c.motivo_suspeita ? `: ${String(c.motivo_suspeita).slice(0, 120)}` : ''}.`);
  }

  // ---------- CRLV ----------
  if (!v.eh_crlv) recusas.push('A segunda foto não parece ser o CRLV (documento do veículo).');
  else if (!v.legivel) recusas.push('A foto do CRLV está ilegível. Envie uma foto nítida.');
  else {
    const placaCrlv = String(v.placa || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (placaCrlv && placaCrlv !== String(placa || '')) recusas.push('A placa do CRLV não confere com a placa digitada.');
    if (!placaCrlv) duvidas.push('Placa do CRLV não pôde ser lida.');

    const exercicio = Number(v.exercicio);
    const anoAtual = new Date().getFullYear();
    if (Number.isFinite(exercicio) && exercicio > 1990 && exercicio < anoAtual - 1) {
      recusas.push('O licenciamento do veículo (CRLV) está atrasado. Envie o CRLV do ano atual.');
    }
    if (v.suspeita_adulteracao) duvidas.push('Possível adulteração no CRLV.');
  }

  if (recusas.length) {
    return {
      decisao: 'recusado',
      motivos: recusas,
      mensagem: `Não conseguimos aprovar seus documentos: ${recusas.join(' ')}`,
      leitura
    };
  }
  if (duvidas.length) {
    return {
      decisao: 'revisar',
      motivos: duvidas,
      mensagem: 'Recebemos seus documentos. Eles passarão por uma conferência extra antes da aprovação.',
      leitura
    };
  }
  return { decisao: 'aprovado', motivos: [], mensagem: 'Documentos aprovados automaticamente.', leitura };
}

// Guarda o resultado (sem as fotos) para consulta no painel
export async function salvarResultadoVerificacao(motoristaId, resultado) {
  try {
    const resumo = JSON.stringify({
      decisao: resultado.decisao,
      motivos: resultado.motivos,
      leitura: resultado.leitura
    }).slice(0, 8000);
    await sql`
      UPDATE motoristas
      SET verificacao_ia = ${resumo},
          verificacao_ia_em = CURRENT_TIMESTAMP,
          motivo_recusa = ${resultado.decisao === 'aprovado' ? null : resultado.motivos.join(' ').slice(0, 500)}
      WHERE id = ${motoristaId};
    `;
  } catch (e) {
    console.warn('[verificação IA] Falha ao salvar resultado:', e.message);
  }
}

// Se a IA estava fora do ar no cadastro, tenta de novo sozinha a cada 10 minutos
async function reprocessarPendentes() {
  try {
    const pendentes = await sql`
      SELECT id, nome, cpf, cnh_numero, categoria, veiculo_placa, doc_cnh_url, doc_crlv_url
      FROM motoristas
      WHERE status_aprovacao = 'pendente'
        AND (verificacao_ia IS NULL OR verificacao_ia LIKE '%"decisao":"erro"%')
        AND doc_cnh_url LIKE 'data:image%'
        AND doc_crlv_url LIKE 'data:image%'
      ORDER BY id
      LIMIT 5;
    `;
    for (const m of pendentes) {
      const r = await verificarDocumentosMotoristaIA({
        nome: m.nome,
        cpf: String(m.cpf || '').replace(/\D/g, ''),
        cnhNumero: String(m.cnh_numero || '').replace(/\D/g, ''),
        categoria: m.categoria,
        placa: String(m.veiculo_placa || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
        fotoCnh: m.doc_cnh_url,
        fotoCrlv: m.doc_crlv_url
      });
      await salvarResultadoVerificacao(m.id, r);
      // Só aprova sozinho. Se a IA apontar problema, fica pendente com o motivo salvo.
      if (r.decisao === 'aprovado') {
        await sql`UPDATE motoristas SET status_aprovacao = 'aprovado' WHERE id = ${m.id} AND status_aprovacao = 'pendente';`;
      }
    }
  } catch (e) {
    console.warn('[verificação IA] Falha no reprocessamento:', e.message);
  }
}
setTimeout(reprocessarPendentes, 2 * 60 * 1000).unref();
setInterval(reprocessarPendentes, 10 * 60 * 1000).unref();