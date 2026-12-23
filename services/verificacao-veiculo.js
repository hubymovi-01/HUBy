// services/verificacao-veiculo.js
// ============================================================================
// FOTO DO VEÍCULO DO MOTORISTA (mostrada ao passageiro quando a corrida é aceita)
// A IA (Gemini) só LÊ a foto: se é um veículo de verdade, se a placa aparece e
// qual é a placa. Quem decide é o código abaixo, com regras fixas:
//   - precisa ser foto de um carro/moto (não print de tela, não montagem)
//   - a placa precisa estar visível e ser a MESMA do cadastro (CRLV)
// Resultado: 'aprovada' (aparece para o passageiro), 'recusada' (motorista envia
// outra) ou 'revisar' (IA indisponível: fica pendente e é reprocessada sozinha).
// ============================================================================
import { sql } from '../db.js';

const MODELOS_GEMINI = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];

const PROMPT = `Você confere fotos de veículos de motoristas de aplicativo no Brasil.
Receberá UMA imagem. Responda SOMENTE com um JSON neste formato exato:
{
  "eh_veiculo": true ou false,
  "tipo": "carro", "moto" ou "outro",
  "placa_visivel": true ou false,
  "placa": "placa sem traço, só letras e números, ou vazio",
  "cor": "cor predominante do veículo",
  "eh_foto_de_tela_ou_montagem": true ou false
}
Regras: "eh_veiculo" é true só se a foto mostrar um carro ou moto real. "placa_visivel" é true só se
for possível ler a placa inteira. Marque "eh_foto_de_tela_ou_montagem" se for print, foto de outra tela,
imagem da internet, desenho ou montagem. Não invente dados.`;

async function garantirColunasVeiculo() {
  try {
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_foto_url TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_foto_pendente_url TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_foto_status TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_foto_motivo TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_foto_em TIMESTAMP WITH TIME ZONE;`;
  } catch (e) {
    console.warn('[foto veículo] Aviso ao preparar colunas:', e.message);
  }
}
garantirColunasVeiculo();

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

const limparPlaca = (p) => String(p || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

// Placa antiga (ABC1234) e Mercosul (ABC1C34) do mesmo carro contam como iguais
function mesmaPlaca(a, b) {
  const x = limparPlaca(a);
  const y = limparPlaca(b);
  if (x.length !== 7 || y.length !== 7) return false;
  if (x === y) return true;
  const paraMercosul = (p) => (/^[A-Z]{3}[0-9]{4}$/.test(p) ? p.slice(0, 4) + 'ABCDEFGHIJ'[Number(p[4])] + p.slice(5) : p);
  return paraMercosul(x) === paraMercosul(y);
}

async function lerFotoComIA(foto) {
  const apiKey = process.env.GEMINI_API_KEY;
  const img = separarImagem(foto);
  if (!apiKey || !img) return null;

  const inicio = Date.now();
  for (const modelo of MODELOS_GEMINI) {
    const restante = 30000 - (Date.now() - inicio);
    if (restante < 5000) break;
    const controle = new AbortController();
    const timer = setTimeout(() => controle.abort(), restante);
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: controle.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: img.mimeType, data: img.data } }] }],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 300,
            responseMimeType: 'application/json',
            ...(modelo.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {})
          }
        })
      });
      if (!resp.ok) continue;
      const dados = await resp.json().catch(() => null);
      const texto = dados?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const json = lerJSON(texto);
      if (json && typeof json.eh_veiculo === 'boolean') return json;
    } catch (e) {
      console.warn(`[foto veículo] ${modelo} falhou:`, e.message);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// Decide com regras fixas a partir do que a IA leu
export async function verificarFotoVeiculoIA({ foto, placa, categoria }) {
  const leitura = await lerFotoComIA(foto);
  if (!leitura) {
    return { decisao: 'revisar', mensagem: 'Foto recebida. Ela será conferida em instantes.' };
  }

  if (leitura.eh_foto_de_tela_ou_montagem) {
    return { decisao: 'recusada', mensagem: 'Tire a foto do veículo na hora, pela câmera. Prints e fotos de outra tela não são aceitos.' };
  }
  if (!leitura.eh_veiculo) {
    return { decisao: 'recusada', mensagem: 'Não encontramos um veículo na foto. Fotografe o carro (ou a moto) de frente.' };
  }

  const ehMoto = /moto|flash/i.test(String(categoria || ''));
  if (ehMoto && leitura.tipo === 'carro') {
    return { decisao: 'recusada', mensagem: 'Seu cadastro é de moto, mas a foto mostra um carro.' };
  }
  if (!ehMoto && leitura.tipo === 'moto') {
    return { decisao: 'recusada', mensagem: 'Seu cadastro é de carro, mas a foto mostra uma moto.' };
  }

  if (!leitura.placa_visivel || limparPlaca(leitura.placa).length !== 7) {
    return { decisao: 'recusada', mensagem: 'A placa precisa aparecer inteira e legível na foto. Fotografe de frente (moto: de trás).' };
  }
  if (!mesmaPlaca(leitura.placa, placa)) {
    return { decisao: 'recusada', mensagem: 'A placa da foto é diferente da placa do seu documento (CRLV).' };
  }

  return { decisao: 'aprovada', mensagem: 'Foto do veículo conferida!' };
}

// Rotina: fotos que ficaram pendentes (IA fora do ar) são conferidas de novo
async function reprocessarFotosPendentes() {
  try {
    const pendentes = await sql`
      SELECT id, veiculo_foto_pendente_url, veiculo_placa, categoria
      FROM motoristas
      WHERE veiculo_foto_status = 'pendente'
        AND veiculo_foto_pendente_url IS NOT NULL
        AND excluido_em IS NULL
      LIMIT 10;
    `;
    for (const m of pendentes) {
      const r = await verificarFotoVeiculoIA({ foto: m.veiculo_foto_pendente_url, placa: m.veiculo_placa, categoria: m.categoria });
      if (r.decisao === 'aprovada') {
        await sql`
          UPDATE motoristas
          SET veiculo_foto_url = veiculo_foto_pendente_url, veiculo_foto_pendente_url = NULL,
              veiculo_foto_status = 'aprovada', veiculo_foto_motivo = NULL, veiculo_foto_em = CURRENT_TIMESTAMP
          WHERE id = ${m.id} AND veiculo_foto_status = 'pendente';
        `;
      } else if (r.decisao === 'recusada') {
        await sql`
          UPDATE motoristas
          SET veiculo_foto_pendente_url = NULL, veiculo_foto_status = 'recusada', veiculo_foto_motivo = ${r.mensagem}
          WHERE id = ${m.id} AND veiculo_foto_status = 'pendente';
        `;
      }
    }
  } catch (e) {
    console.warn('[foto veículo] Falha ao reprocessar pendentes:', e.message);
  }
}
setTimeout(reprocessarFotosPendentes, 4 * 60 * 1000).unref();
setInterval(reprocessarFotosPendentes, 10 * 60 * 1000).unref();