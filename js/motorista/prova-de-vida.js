// js/motorista/prova-de-vida.js - Prova de vida do motorista (estilo banco)
// A câmera da frente abre AO VIVO; um detector de rosto roda no próprio celular e
// guia o motorista: enquadrar o rosto, virar a cabeça para o lado pedido e piscar.
// No fim, o app manda 2 fotos (de frente e virada) para o servidor, que dá a palavra final.
// Se o detector não carregar (internet fraca), a verificação segue por tempo: o servidor confere do mesmo jeito.
import { API_URL, sonsHUBy } from '../config.js';
import { notificar } from '../util/alertas-huby.js';

const VERSAO_MEDIAPIPE = '0.10.14';
const URL_MEDIAPIPE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSAO_MEDIAPIPE}`;
const URL_MODELO_ROSTO = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const TEMPO_MAXIMO_MS = 60 * 1000;
const LARGURA_FOTO = 480;

let detectorPronto = null; // carrega uma vez só e reaproveita

// ============================================================================
// VISUAL
// ============================================================================
function injetarEstilo() {
  if (document.getElementById('estiloProvaDeVidaHUBy')) return;
  const css = document.createElement('style');
  css.id = 'estiloProvaDeVidaHUBy';
  css.textContent = `
    #provaDeVidaHUBy{position:fixed;inset:0;z-index:100080;display:flex;flex-direction:column;align-items:center;
      background:radial-gradient(120% 60% at 50% 30%,#0E1A2B 0%,#05080F 70%);color:#F3F6FA;
      font-family:"Plus Jakarta Sans",system-ui,sans-serif;padding:calc(env(safe-area-inset-top,0px) + 12px) 20px calc(env(safe-area-inset-bottom,0px) + 18px);overflow-y:auto}
    #provaDeVidaHUBy *{box-sizing:border-box}
    .pv-topo{width:100%;max-width:430px;display:flex;align-items:center;justify-content:space-between;gap:12px}
    .pv-topo b{font-size:16px;font-weight:700}
    .pv-x{width:44px;height:44px;border-radius:50%;border:1px solid #1F2A3B;background:#0C1320;color:#93A3B8;font-size:18px;cursor:pointer}
    .pv-selo{display:inline-flex;gap:6px;font-size:12px;font-weight:700;color:#10B981;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.3);padding:4px 10px;border-radius:999px;margin-top:12px}
    .pv-palco{position:relative;width:min(72vw,290px);aspect-ratio:3/4;margin-top:20px;flex-shrink:0}
    .pv-cam{position:absolute;inset:0;border-radius:50%;overflow:hidden;background:#111A26}
    .pv-cam video{width:100%;height:100%;object-fit:cover;transform:scaleX(-1)}
    .pv-anel{position:absolute;inset:-12px;width:calc(100% + 24px);height:calc(100% + 24px);overflow:visible}
    .pv-trilho{fill:none;stroke:#1F2A3B;stroke-width:6}
    .pv-prog{fill:none;stroke:#10B981;stroke-width:6;stroke-linecap:round;transition:stroke-dashoffset .6s ease,stroke .3s}
    .pv-scan{position:absolute;left:8%;right:8%;top:15%;height:3px;border-radius:3px;background:linear-gradient(90deg,transparent,#34D399,transparent);box-shadow:0 0 18px #10B981;opacity:0}
    .pv-scan.on{opacity:1;animation:pvDesce 1.8s ease-in-out infinite alternate}
    @keyframes pvDesce{to{top:85%}}
    .pv-seta{position:absolute;top:50%;font-size:40px;font-weight:800;color:#10B981;opacity:0;transform:translateY(-50%);transition:opacity .3s;line-height:1}
    .pv-seta.esq{left:-34px}.pv-seta.dir{right:-34px}
    .pv-seta.on{opacity:1;animation:pvEmpurra 1s ease-in-out infinite}
    @keyframes pvEmpurra{50%{transform:translate(var(--pv-mov,-8px),-50%)}}
    .pv-texto{width:100%;max-width:430px;text-align:center;margin-top:26px;min-height:120px}
    .pv-texto h2{font-size:23px;line-height:1.15;margin:0;font-weight:800}
    .pv-texto p{margin:8px 0 0;color:#93A3B8;font-size:15px;line-height:1.4}
    .pv-passos{display:flex;justify-content:center;gap:8px;margin-top:12px}
    .pv-passos span{height:6px;width:34px;border-radius:6px;background:#1F2A3B;transition:all .3s}
    .pv-passos span.on{background:#10B981;width:44px}.pv-passos span.ok{background:#10B981}
    .pv-spin{width:26px;height:26px;border:3px solid #1F2A3B;border-top-color:#10B981;border-radius:50%;animation:pvRoda .8s linear infinite;margin:0 auto 10px;display:none}
    .pv-spin.on{display:block}
    @keyframes pvRoda{to{transform:rotate(360deg)}}
    .pv-acoes{width:100%;max-width:430px;display:none;flex-direction:column;gap:10px;margin-top:6px}
    .pv-acoes.on{display:flex}
    .pv-btn{width:100%;min-height:56px;border:0;border-radius:999px;background:#10B981;color:#04261B;font-weight:800;font-size:16px;cursor:pointer}
    .pv-btn2{width:100%;min-height:48px;border-radius:999px;border:1px solid #1F2A3B;background:transparent;color:#CBD5E1;font-weight:700;font-size:14px;cursor:pointer}
    .pv-check{width:76px;height:76px;border-radius:50%;background:#10B981;display:grid;place-items:center;margin:0 auto 12px;box-shadow:0 0 0 10px rgba(16,185,129,.15);animation:pvPop .5s cubic-bezier(.2,1.4,.4,1)}
    @keyframes pvPop{from{transform:scale(.3)}}
    @media (prefers-reduced-motion:reduce){#provaDeVidaHUBy *{animation:none!important;transition:none!important}}
  `;
  document.head.appendChild(css);
}

function montarTela() {
  injetarEstilo();
  document.getElementById('provaDeVidaHUBy')?.remove();
  const el = document.createElement('div');
  el.id = 'provaDeVidaHUBy';
  el.innerHTML = `
    <div class="pv-topo">
      <button type="button" class="pv-x" data-pv="fechar" aria-label="Cancelar verificação">✕</button>
      <b>Verificação de identidade</b>
      <span style="width:44px"></span>
    </div>
    <span class="pv-selo">🛡️ Segurança do turno</span>
    <div class="pv-palco">
      <div class="pv-cam"><video data-pv="video" autoplay playsinline muted></video></div>
      <div class="pv-scan" data-pv="scan"></div>
      <svg class="pv-anel" viewBox="0 0 324 424" preserveAspectRatio="none" aria-hidden="true">
        <ellipse class="pv-trilho" cx="162" cy="212" rx="156" ry="206"></ellipse>
        <path class="pv-prog" data-pv="anel" d="M162 6 A156 206 0 1 1 162 418 A156 206 0 1 1 162 6" pathLength="100" stroke-dasharray="100" stroke-dashoffset="100"></path>
      </svg>
      <span class="pv-seta esq" data-pv="setaEsq" style="--pv-mov:-8px">‹</span>
      <span class="pv-seta dir" data-pv="setaDir" style="--pv-mov:8px">›</span>
    </div>
    <div class="pv-texto" data-pv="caixaTexto">
      <div class="pv-spin" data-pv="spin"></div>
      <div data-pv="check"></div>
      <h2 data-pv="titulo">Abrindo a câmera...</h2>
      <p data-pv="sub">Permita o acesso à câmera se o celular pedir.</p>
      <div class="pv-passos"><span data-pv="p0"></span><span data-pv="p1"></span><span data-pv="p2"></span></div>
    </div>
    <div class="pv-acoes" data-pv="acoes">
      <button type="button" class="pv-btn" data-pv="botaoPrincipal">Tentar de novo</button>
      <button type="button" class="pv-btn2" data-pv="botaoSecundario">Cancelar</button>
    </div>
  `;
  document.body.appendChild(el);
  const q = (nome) => el.querySelector(`[data-pv="${nome}"]`);
  return {
    raiz: el,
    video: q('video'),
    q,
    texto(titulo, sub = '') {
      q('titulo').textContent = titulo;
      q('sub').textContent = sub;
    },
    anel(pct, cor = '#10B981') {
      q('anel').style.strokeDashoffset = String(100 - pct);
      q('anel').style.stroke = cor;
    },
    passos(n) {
      ['p0', 'p1', 'p2'].forEach((id, i) => { q(id).className = i < n ? 'ok' : (i === n ? 'on' : ''); });
    },
    seta(lado) {
      q('setaEsq').classList.toggle('on', lado === 'esquerda');
      q('setaDir').classList.toggle('on', lado === 'direita');
    },
    scan(ligado) { q('scan').classList.toggle('on', ligado); },
    carregando(ligado) { q('spin').classList.toggle('on', ligado); },
    sucesso() {
      q('check').innerHTML = '<div class="pv-check"><svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#04261B" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg></div>';
    },
    acoes(visivel, principal = 'Tentar de novo', secundario = 'Cancelar') {
      q('acoes').classList.toggle('on', visivel);
      q('botaoPrincipal').textContent = principal;
      q('botaoSecundario').textContent = secundario;
    }
  };
}

// ============================================================================
// CÂMERA, DETECTOR E FOTOS
// ============================================================================
async function abrirCameraFrontal(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('sem_camera');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
  } catch (e) {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
  }
  video.srcObject = stream;
  await new Promise((resolve) => {
    if (video.readyState >= 2) return resolve();
    video.onloadeddata = () => resolve();
    setTimeout(resolve, 4000);
  });
  try { await video.play(); } catch (e) {}
  return stream;
}

function comTempoLimite(promessa, ms) {
  return Promise.race([promessa, new Promise((_, rej) => setTimeout(() => rej(new Error('tempo')), ms))]);
}

function carregarDetector() {
  if (detectorPronto) return detectorPronto;
  detectorPronto = (async () => {
    const vision = await import(`${URL_MEDIAPIPE}/vision_bundle.mjs`);
    const arquivos = await vision.FilesetResolver.forVisionTasks(`${URL_MEDIAPIPE}/wasm`);
    const opcoes = (delegate) => ({
      baseOptions: { modelAssetPath: URL_MODELO_ROSTO, delegate },
      runningMode: 'VIDEO',
      numFaces: 2,
      outputFaceBlendshapes: true
    });
    try {
      return await vision.FaceLandmarker.createFromOptions(arquivos, opcoes('GPU'));
    } catch (e) {
      return await vision.FaceLandmarker.createFromOptions(arquivos, opcoes('CPU'));
    }
  })().catch((e) => {
    detectorPronto = null; // na próxima vez tenta de novo
    throw e;
  });
  return detectorPronto;
}

// Foto sem espelhar (como a câmera vê), reduzida para não pesar na internet
function tirarFoto(video) {
  const w = video.videoWidth || 640;
  const h = video.videoHeight || 480;
  const canvas = document.createElement('canvas');
  canvas.width = LARGURA_FOTO;
  canvas.height = Math.round((h / w) * LARGURA_FOTO);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.82);
}

// Lê a posição do rosto a partir dos pontos do detector
function analisarRosto(resultado) {
  const rostos = resultado?.faceLandmarks || [];
  if (rostos.length === 0) return { qtd: 0 };
  if (rostos.length > 1) return { qtd: rostos.length };
  const p = rostos[0];
  const ladoA = p[234];
  const ladoB = p[454];
  const nariz = p[1];
  const topo = p[10];
  const queixo = p[152];
  const largura = Math.abs(ladoB.x - ladoA.x);
  const giro = largura > 0 ? (nariz.x - Math.min(ladoA.x, ladoB.x)) / largura : 0.5; // 0,5 = de frente
  const centroX = (ladoA.x + ladoB.x) / 2;
  const centroY = (topo.y + queixo.y) / 2;
  const altura = Math.abs(queixo.y - topo.y);

  let piscando = null;
  const formas = resultado?.faceBlendshapes?.[0]?.categories;
  if (Array.isArray(formas)) {
    const valor = (nome) => formas.find((c) => c.categoryName === nome)?.score ?? 0;
    piscando = Math.min(valor('eyeBlinkLeft'), valor('eyeBlinkRight'));
  }
  return { qtd: 1, giro, centroX, centroY, altura, piscando };
}

function problemaEnquadramento(r) {
  if (r.qtd === 0) return ['Nenhum rosto encontrado', 'Mostre o seu rosto dentro da moldura.'];
  if (r.qtd > 1) return ['Só você na câmera', 'Tem mais de um rosto aparecendo.'];
  if (r.altura < 0.32) return ['Aproxime o rosto', 'Chegue um pouco mais perto da câmera.'];
  if (r.altura > 0.85) return ['Afaste um pouco', 'O rosto precisa caber inteiro na moldura.'];
  if (Math.abs(r.centroX - 0.5) > 0.16 || Math.abs(r.centroY - 0.5) > 0.18) return ['Centralize o rosto', 'Deixe o rosto no meio da moldura.'];
  if (Math.abs(r.giro - 0.5) > 0.12) return ['Olhe de frente', 'Fique de frente para a câmera.'];
  return null;
}

// ============================================================================
// FLUXO PRINCIPAL
// ============================================================================
async function pedirDesafio() {
  const token = localStorage.getItem('huby_token') || '';
  const resp = await fetch(`${API_URL}/api/motoristas/prova-de-vida/desafio?t=${Date.now()}`, {
    cache: 'no-store',
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.codigo) throw new Error(data.erro || 'Não foi possível iniciar a verificação.');
  return { codigo: String(data.codigo), lado: data.lado === 'direita' ? 'direita' : 'esquerda' };
}

async function enviarProva(desafio, fotoFrente, fotoVirada) {
  const token = localStorage.getItem('huby_token') || '';
  const resp = await fetch(`${API_URL}/api/motoristas/verificar-selfie`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({
      selfie_base64: fotoFrente,
      prova: { codigo: desafio.codigo, lado: desafio.lado, foto_virada: fotoVirada }
    })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.erro || 'Não foi possível confirmar sua identidade.');
  return data;
}

// Roda uma tentativa completa. Devolve true (aprovado), false (cancelou) ou lança erro (tentar de novo).
function executarTentativa(tela, contexto) {
  return new Promise(async (resolve, reject) => {
    const { video } = tela;
    let encerrado = false;
    let quadro = null;
    const timers = [];
    const fim = (fn, valor) => {
      if (encerrado) return;
      encerrado = true;
      if (quadro) cancelAnimationFrame(quadro);
      timers.forEach(clearTimeout);
      fn(valor);
    };
    contexto.cancelarTentativa = () => fim(resolve, false);

    tela.acoes(false);
    tela.carregando(false);
    tela.q('check').innerHTML = '';
    tela.anel(0);
    tela.passos(-1);
    tela.seta(null);
    tela.scan(false);

    let desafio;
    try {
      tela.texto('Preparando a verificação...', 'Só um instante.');
      tela.carregando(true);
      desafio = await pedirDesafio();
      if (!contexto.stream) contexto.stream = await comTempoLimite(abrirCameraFrontal(video), 15000);
    } catch (e) {
      tela.carregando(false);
      let msg = e?.message || 'Verifique a internet e tente de novo.';
      if (e?.name === 'NotAllowedError' || e?.message === 'sem_camera') msg = 'Permita o acesso à câmera nas configurações do celular e tente de novo.';
      if (e?.message === 'tempo') msg = 'A câmera não abriu. Feche outros apps que usam a câmera e tente de novo.';
      return fim(reject, new Error(msg));
    }

    let detector = null;
    try {
      tela.texto('Preparando a câmera...', 'Carregando o leitor de rosto.');
      detector = await comTempoLimite(carregarDetector(), 15000);
    } catch (e) {
      detector = null; // segue no modo por tempo
    }
    tela.carregando(false);
    if (encerrado) return;

    timers.push(setTimeout(() => fim(reject, new Error('O tempo acabou. Toque em "Tentar de novo".')), TEMPO_MAXIMO_MS));

    const nomeLado = desafio.lado === 'direita' ? 'direita' : 'esquerda';
    let fotoFrente = null;
    let fotoVirada = null;

    const finalizar = async () => {
      tela.seta(null);
      tela.scan(false);
      tela.anel(100);
      tela.passos(3);
      tela.carregando(true);
      tela.texto('Conferindo com seu cadastro', 'Isso leva só alguns segundos.');
      try {
        await enviarProva(desafio, fotoFrente, fotoVirada);
        if (encerrado) return;
        tela.carregando(false);
        tela.sucesso();
        tela.texto('Identidade confirmada', 'Você pode ficar online pelas próximas 12 horas.');
        if (sonsHUBy?.tocarSucessoAceite) sonsHUBy.tocarSucessoAceite();
        timers.push(setTimeout(() => fim(resolve, true), 1300));
      } catch (e) {
        tela.carregando(false);
        fim(reject, e);
      }
    };

    // ---------- Modo por tempo (sem leitor de rosto) ----------
    if (!detector) {
      tela.scan(true);
      tela.passos(0);
      tela.texto('Olhe de frente para a câmera', 'Fique parado, com o rosto dentro da moldura.');
      timers.push(setTimeout(() => {
        fotoFrente = tirarFoto(video);
        tela.anel(40);
        tela.passos(1);
        tela.seta(nomeLado);
        tela.texto(`Vire o rosto para a ${nomeLado}`, 'Devagar, sem sair da moldura.');
      }, 3500));
      timers.push(setTimeout(() => {
        fotoVirada = tirarFoto(video);
        tela.anel(80);
        finalizar();
      }, 7000));
      return;
    }

    // ---------- Modo ao vivo (com leitor de rosto) ----------
    let etapa = 'enquadrar';
    let desde = 0;
    let maiorGiro = 0;
    let olhoFechou = false;
    let ultimoTempo = -1;

    const passo = () => {
      if (encerrado) return;
      quadro = requestAnimationFrame(passo);
      if (video.readyState < 2) return;
      const agora = performance.now();
      if (agora - ultimoTempo < 66) return; // ~15 leituras por segundo bastam
      ultimoTempo = agora;

      let r;
      try {
        r = analisarRosto(detector.detectForVideo(video, agora));
      } catch (e) {
        return;
      }

      if (etapa === 'enquadrar') {
        const problema = problemaEnquadramento(r);
        if (problema) {
          desde = 0;
          tela.scan(false);
          tela.anel(r.qtd === 0 ? 100 : 0, r.qtd === 0 ? '#F87171' : '#10B981');
          tela.texto(problema[0], problema[1]);
          return;
        }
        tela.anel(Math.min(33, (desde ? (agora - desde) / 1200 : 0) * 33));
        tela.scan(true);
        tela.passos(0);
        tela.texto('Rosto encontrado', 'Fique parado um instante.');
        if (!desde) desde = agora;
        if (agora - desde > 1200) {
          fotoFrente = tirarFoto(video);
          etapa = 'virar';
          maiorGiro = 0;
          tela.anel(33);
          tela.passos(1);
          tela.seta(nomeLado);
          tela.texto(`Vire o rosto para a ${nomeLado}`, 'Devagar, sem sair da moldura.');
        }
        return;
      }

      if (r.qtd !== 1) {
        tela.texto(r.qtd === 0 ? 'Rosto saiu da moldura' : 'Só você na câmera', 'Volte o rosto para a moldura.');
        return;
      }

      if (etapa === 'virar') {
        const giro = Math.abs(r.giro - 0.5);
        if (giro > maiorGiro && giro > 0.17) {
          maiorGiro = giro;
          fotoVirada = tirarFoto(video); // guarda a foto do ponto mais virado
        }
        if (maiorGiro > 0.2) {
          etapa = 'voltar';
          tela.seta(null);
          tela.anel(55);
          tela.texto('Agora olhe de frente de novo', 'Volte o rosto para o centro.');
        }
        return;
      }

      if (etapa === 'voltar') {
        if (Math.abs(r.giro - 0.5) < 0.1) {
          etapa = r.piscando === null ? 'pronto' : 'piscar';
          if (etapa === 'pronto') return finalizar();
          tela.anel(66);
          tela.passos(2);
          tela.texto('Agora pisque os olhos', 'Feche e abra os olhos, olhando para a tela.');
        }
        return;
      }

      if (etapa === 'piscar') {
        if (r.piscando > 0.45) olhoFechou = true;
        if (olhoFechou && r.piscando < 0.25) {
          etapa = 'pronto';
          finalizar();
        }
      }
    };
    quadro = requestAnimationFrame(passo);
  });
}

// Abre a prova de vida. Devolve true quando o servidor confirmou a identidade.
export function abrirProvaDeVida() {
  return new Promise((resolve) => {
    const tela = montarTela();
    const contexto = { stream: null, cancelarTentativa: null };
    let terminou = false;

    const fechar = (aprovado) => {
      if (terminou) return;
      terminou = true;
      contexto.cancelarTentativa?.();
      try { contexto.stream?.getTracks().forEach((t) => t.stop()); } catch (e) {}
      tela.raiz.remove();
      resolve(aprovado);
    };

    tela.q('fechar').addEventListener('click', () => fechar(false));
    tela.q('botaoSecundario').addEventListener('click', () => fechar(false));

    const tentar = async () => {
      try {
        const aprovado = await executarTentativa(tela, contexto);
        if (aprovado) {
          localStorage.setItem('huby_ultima_selfie_ts', String(Date.now()));
          notificar('Identidade verificada com sucesso!', 'sucesso');
        }
        fechar(aprovado);
      } catch (e) {
        if (terminou) return;
        tela.seta(null);
        tela.scan(false);
        tela.carregando(false);
        tela.anel(100, '#F87171');
        tela.texto('Não deu certo', e?.message || 'Tente de novo.');
        tela.acoes(true);
      }
    };

    tela.q('botaoPrincipal').addEventListener('click', tentar);
    tentar();
  });
}