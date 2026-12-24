// services/verificacao-selfie.js
// ============================================================================
// PROVA DE VIDA DO MOTORISTA AO FICAR ONLINE
// O app filma o rosto ao vivo e manda 2 fotos: uma DE FRENTE e uma com o rosto
// VIRADO para o lado pedido pelo servidor. A IA (Gemini) só OLHA as fotos e
// responde perguntas simples; quem decide é o código abaixo, com regras fixas:
//   'aprovada'  -> pode ficar online
//   'recusada'  -> faz de novo (mão, objeto, outra pessoa, tela, foto parada)
//   'revisar'   -> IA fora do ar: libera para não travar o trabalho, mas avisa o admin
// ============================================================================

const MODELOS_GEMINI = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];

function montarPrompt(temReferencia) {
  return `Você confere a prova de vida de motoristas de aplicativo no Brasil.
Receberá ${temReferencia ? 'TRÊS' : 'DUAS'} imagens, nesta ordem:
IMAGEM 1: o motorista olhando DE FRENTE para a câmera, agora.
IMAGEM 2: o motorista com o rosto VIRADO para um dos lados, poucos segundos depois.${temReferencia ? '\nIMAGEM 3: a foto de referência do cadastro do motorista.' : ''}
Responda SOMENTE com um JSON neste formato exato:
{
  "tem_rosto": true ou false,
  "quantidade_rostos": número de rostos humanos na IMAGEM 1,
  "rosto_nitido": true ou false,
  "eh_foto_de_tela_ou_montagem": true ou false,
  "imagem2_rosto_virado": true ou false,
  "imagem2_mesma_pessoa": "sim", "nao" ou "incerto"${temReferencia ? ',\n  "mesma_pessoa_cadastro": "sim", "nao" ou "incerto"' : ''}
}
Regras: "tem_rosto" é true só se a IMAGEM 1 mostrar o rosto de uma pessoa real (mão, objeto, parede, animal,
desenho ou boneco = false). "rosto_nitido" é true só se o rosto da IMAGEM 1 estiver de frente, iluminado e sem
cobrir olhos e boca. Marque "eh_foto_de_tela_ou_montagem" se a IMAGEM 1 ou a IMAGEM 2 for foto de outra tela
(celular, monitor), print, foto de uma foto impressa ou montagem: procure bordas de tela, reflexos, pixels e moiré.
"imagem2_rosto_virado" é true só se na IMAGEM 2 a cabeça estiver claramente girada para a esquerda ou para a
direita (não de frente). "imagem2_mesma_pessoa" compara a pessoa da IMAGEM 2 com a da IMAGEM 1.${temReferencia ? '\n"mesma_pessoa_cadastro" compara o rosto da IMAGEM 1 com o da IMAGEM 3.' : ''}
Use "incerto" quando não der para comparar com segurança. Não invente dados.`;
}

function separarImagem(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
  if (!m) return null;
  return { mime_type: m[1].toLowerCase().replace('jpg', 'jpeg'), data: m[2] };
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

async function lerFotosComIA(selfie, fotoVirada, referencia) {
  const apiKey = process.env.GEMINI_API_KEY;
  const img1 = separarImagem(selfie);
  const img2 = separarImagem(fotoVirada);
  const img3 = referencia ? separarImagem(referencia) : null;
  if (!apiKey || !img1 || !img2) return null;

  const partes = [{ text: montarPrompt(Boolean(img3)) }, { inline_data: img1 }, { inline_data: img2 }];
  if (img3) partes.push({ inline_data: img3 });

  const inicio = Date.now();
  for (const modelo of MODELOS_GEMINI) {
    const restante = 25000 - (Date.now() - inicio);
    if (restante < 5000) break;
    const controle = new AbortController();
    const timer = setTimeout(() => controle.abort(), restante);
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: controle.signal,
        body: JSON.stringify({
          contents: [{ parts: partes }],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 250,
            responseMimeType: 'application/json',
            ...(modelo.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {})
          }
        })
      });
      if (!resp.ok) continue;
      const dados = await resp.json().catch(() => null);
      const texto = dados?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const json = lerJSON(texto);
      if (json && typeof json.tem_rosto === 'boolean') return { ...json, comparou: Boolean(img3) };
    } catch (e) {
      console.warn(`[prova de vida] ${modelo} falhou:`, e.message);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

const resposta = (v) => String(v || '').toLowerCase();

// Decide com regras fixas a partir do que a IA viu
export async function verificarSelfieMotoristaIA({ selfie, fotoVirada, referencia }) {
  const leitura = await lerFotosComIA(selfie, fotoVirada, referencia);
  if (!leitura) {
    return { decisao: 'revisar', mensagem: 'Verificação recebida. Ela será conferida pela equipe HUBy.' };
  }

  if (leitura.eh_foto_de_tela_ou_montagem) {
    return { decisao: 'recusada', mensagem: 'Use o seu rosto de verdade na frente da câmera. Foto de outra tela ou de foto impressa não vale.' };
  }
  if (!leitura.tem_rosto) {
    return { decisao: 'recusada', mensagem: 'Não encontramos o seu rosto. Use a câmera da frente e enquadre o rosto na moldura.' };
  }
  if (Number(leitura.quantidade_rostos) !== 1) {
    return { decisao: 'recusada', mensagem: 'Só você deve aparecer na câmera. Tente de novo sem outras pessoas.' };
  }
  if (!leitura.rosto_nitido) {
    return { decisao: 'recusada', mensagem: 'Rosto escuro ou coberto. Procure luz, tire boné e óculos escuros e tente de novo.' };
  }
  if (!leitura.imagem2_rosto_virado) {
    return { decisao: 'recusada', mensagem: 'Não vimos o rosto virar. Quando pedir, gire a cabeça devagar para o lado indicado.' };
  }
  if (resposta(leitura.imagem2_mesma_pessoa) !== 'sim') {
    return { decisao: 'recusada', mensagem: 'A pessoa mudou durante a verificação. Faça de novo, sozinho na frente da câmera.' };
  }

  if (leitura.comparou) {
    const mesma = resposta(leitura.mesma_pessoa_cadastro);
    if (mesma === 'nao') {
      return { decisao: 'recusada', mensagem: 'O rosto não confere com o do seu cadastro. Somente o motorista cadastrado pode ficar online.' };
    }
    if (mesma !== 'sim') {
      return { decisao: 'recusada', mensagem: 'Não deu para confirmar que é você. Faça de novo, de frente e em lugar claro.' };
    }
    return { decisao: 'aprovada', mensagem: 'Identidade verificada!', comparou: true };
  }

  // Sem foto de referência no cadastro: a prova de vida passou, mas não houve comparação
  return { decisao: 'aprovada', mensagem: 'Identidade verificada!', comparou: false };
}