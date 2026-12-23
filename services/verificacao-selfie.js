// services/verificacao-selfie.js
// ============================================================================
// SELFIE DO MOTORISTA AO FICAR ONLINE
// A IA (Gemini) só OLHA as fotos e responde perguntas simples:
//   - tem UM rosto humano nítido? é foto tirada na hora (não print/tela)?
//   - é a mesma pessoa da foto de referência do cadastro?
// Quem decide é o código abaixo, com regras fixas:
//   'aprovada'  -> pode ficar online
//   'recusada'  -> tira outra selfie (mão, objeto, outra pessoa, tela, foto escura)
//   'revisar'   -> IA fora do ar: libera para não travar o trabalho, mas avisa o admin
// ============================================================================

const MODELOS_GEMINI = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];

const PROMPT_COM_REFERENCIA = `Você confere a selfie de segurança de motoristas de aplicativo no Brasil.
Receberá DUAS imagens: a IMAGEM 1 é a selfie tirada agora; a IMAGEM 2 é a foto de referência do cadastro.
Responda SOMENTE com um JSON neste formato exato:
{
  "tem_rosto": true ou false,
  "quantidade_rostos": número de rostos humanos na IMAGEM 1,
  "rosto_nitido": true ou false,
  "eh_foto_de_tela_ou_montagem": true ou false,
  "mesma_pessoa": "sim", "nao" ou "incerto"
}
Regras: "tem_rosto" é true só se a IMAGEM 1 mostrar o rosto de uma pessoa real (mão, objeto, parede, animal,
desenho ou boneco = false). "rosto_nitido" é true só se o rosto estiver de frente, iluminado e sem cobrir olhos
e boca. Marque "eh_foto_de_tela_ou_montagem" se a IMAGEM 1 for foto de outra tela, print, foto de uma foto
impressa ou montagem. "mesma_pessoa" compara o rosto da IMAGEM 1 com o da IMAGEM 2; use "incerto" se não der
para comparar com segurança. Não invente dados.`;

const PROMPT_SEM_REFERENCIA = `Você confere a selfie de segurança de motoristas de aplicativo no Brasil.
Receberá UMA imagem: a selfie tirada agora. Responda SOMENTE com um JSON neste formato exato:
{
  "tem_rosto": true ou false,
  "quantidade_rostos": número de rostos humanos na imagem,
  "rosto_nitido": true ou false,
  "eh_foto_de_tela_ou_montagem": true ou false
}
Regras: "tem_rosto" é true só se a imagem mostrar o rosto de uma pessoa real (mão, objeto, parede, animal,
desenho ou boneco = false). "rosto_nitido" é true só se o rosto estiver de frente, iluminado e sem cobrir olhos
e boca. Marque "eh_foto_de_tela_ou_montagem" se for foto de outra tela, print, foto de uma foto impressa ou
montagem. Não invente dados.`;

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

async function lerSelfieComIA(selfie, referencia) {
  const apiKey = process.env.GEMINI_API_KEY;
  const imgSelfie = separarImagem(selfie);
  const imgRef = referencia ? separarImagem(referencia) : null;
  if (!apiKey || !imgSelfie) return null;

  const partes = imgRef
    ? [{ text: PROMPT_COM_REFERENCIA }, { inline_data: imgSelfie }, { inline_data: imgRef }]
    : [{ text: PROMPT_SEM_REFERENCIA }, { inline_data: imgSelfie }];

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
            maxOutputTokens: 200,
            responseMimeType: 'application/json',
            ...(modelo.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {})
          }
        })
      });
      if (!resp.ok) continue;
      const dados = await resp.json().catch(() => null);
      const texto = dados?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const json = lerJSON(texto);
      if (json && typeof json.tem_rosto === 'boolean') return { ...json, comparou: Boolean(imgRef) };
    } catch (e) {
      console.warn(`[selfie] ${modelo} falhou:`, e.message);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// Decide com regras fixas a partir do que a IA viu
export async function verificarSelfieMotoristaIA({ selfie, referencia }) {
  const leitura = await lerSelfieComIA(selfie, referencia);
  if (!leitura) {
    return { decisao: 'revisar', mensagem: 'Selfie recebida. Ela será conferida pela equipe HUBy.' };
  }

  if (leitura.eh_foto_de_tela_ou_montagem) {
    return { decisao: 'recusada', mensagem: 'Tire a selfie na hora, pela câmera da frente. Foto de outra tela ou de foto impressa não vale.' };
  }
  if (!leitura.tem_rosto) {
    return { decisao: 'recusada', mensagem: 'Não encontramos o seu rosto na foto. Use a câmera da frente e enquadre o rosto.' };
  }
  if (Number(leitura.quantidade_rostos) !== 1) {
    return { decisao: 'recusada', mensagem: 'Só você deve aparecer na selfie. Tire de novo sem outras pessoas.' };
  }
  if (!leitura.rosto_nitido) {
    return { decisao: 'recusada', mensagem: 'Rosto escuro ou coberto. Procure luz, tire boné e óculos escuros e tente de novo.' };
  }

  if (leitura.comparou) {
    const mesma = String(leitura.mesma_pessoa || '').toLowerCase();
    if (mesma === 'nao') {
      return { decisao: 'recusada', mensagem: 'O rosto da selfie não confere com o do seu cadastro. Somente o motorista cadastrado pode ficar online.' };
    }
    if (mesma !== 'sim') {
      return { decisao: 'recusada', mensagem: 'Não deu para confirmar que é você. Tire a selfie de frente, em lugar claro.' };
    }
    return { decisao: 'aprovada', mensagem: 'Identidade verificada!', comparou: true };
  }

  // Sem foto de referência no cadastro: aceita o rosto real, mas registra que não houve comparação
  return { decisao: 'aprovada', mensagem: 'Identidade verificada!', comparou: false };
}