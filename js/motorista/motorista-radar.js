// js/motorista/motorista-radar.js - Radar Sincronizado + Cancelamento Instantâneo + Aba de Agendamentos
// Segurança: todo texto vindo do passageiro (endereços, observação, cupom) é exibido como texto puro.
import { API_URL, sonsHUBy, calcularPreco, aplicarObjetoTarifas, TAXA_PLATAFORMA_ATUAL } from '../config.js';
import { estado } from './motorista-estado.js';
import { preVisualizarRotaPedido, aceitarCorrida } from './motorista-corrida.js';
import { notificar } from '../util/alertas-huby.js';

let intervalAlertaChamada = null;
let wakeLockSentinela = null;
let gpsFallbackEmAndamento = false;
let alternandoOnline = false;
let jaPediuSelfiePeloServidor = false;
let abaRadarAtual = 'agora'; // 'agora' | 'agendados'
let ultimosPedidosAgora = [];
let ultimosPedidosAgendados = [];
let intervalContadorChamadas = null;

// Dados completos de cada chamada na tela (o botão guarda só o id)
const pedidosNaTela = new Map();

const VALIDADE_SELFIE_MS = 12 * 60 * 60 * 1000;
const TEMPO_EXPIRACAO_TELA_MS = 30 * 1000;
const CIRCUNFERENCIA_RELOGIO = 138.2; // círculo do relógio da chamada (raio 22)
const STATUS_AINDA_DISPONIVEL = ['pendente', 'aguardando', 'buscando', 'criado', 'agendado'];

const getSocketIO = () => (typeof io !== 'undefined' ? io : (window.io || null));

// ============================================================================
// AJUDANTES DE SEGURANÇA E DE VALORES
// ============================================================================
function escaparHTML(valor) {
  return String(valor ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function numeroOuNulo(valor) {
  if (valor === null || valor === undefined || valor === '') return null;
  const n = Number(valor);
  return Number.isFinite(n) ? n : null;
}

function coordsValidas(lat, lng) {
  const a = numeroOuNulo(lat);
  const b = numeroOuNulo(lng);
  if (a === null || b === null || (a === 0 && b === 0)) return null;
  if (Math.abs(a) > 90 || Math.abs(b) > 180) return null;
  return [a, b];
}

// Taxa do NÍVEL do motorista (Bronze/Prata/Ouro); cai na taxa geral só se ainda não carregou
export function taxaDoMotorista() {
  const taxaNivel = numeroOuNulo(estado.taxaHubyMotorista);
  if (taxaNivel !== null) return taxaNivel;
  return Number(TAXA_PLATAFORMA_ATUAL ?? 15);
}

function fatorRepasseMotorista() {
  return Math.max(0.1, (100 - taxaDoMotorista()) / 100);
}

function limparPreVisualizacaoPresaNoMapa() {
  estado.pedidoEmAnalise = null;
  document.getElementById('bannerNavegacao3D')?.remove();
  document.getElementById('painelPreVisualizacaoCorrida')?.remove();
  try {
    estado.hubyMapa?.limparRota?.();
    estado.hubyMapa?.limparDestino?.();
  } catch (e) {}
}

function extrairMetadadosSincronizados(p) {
  let obs = String(p.observacao || '').trim();
  let cupom = String(p.cupom_codigo || p.cupomCodigo || '').trim();
  let descontoPct = 0;
  let agendadoPara = p.agendado_para || p.agendadoPara || null;

  if (Array.isArray(p.paradas)) {
    for (const item of p.paradas) {
      if (item?.nota && !obs) obs = String(item.nota).trim();
      if (item?.cupom && !cupom) cupom = String(item.cupom).trim();
      if (item?.desconto_pct) descontoPct = Number(item.desconto_pct) || 0;
      if (item?.agendado_para && !agendadoPara) agendadoPara = item.agendado_para;
    }
  }

  return {
    obs: obs.slice(0, 300),
    cupom: cupom.slice(0, 40),
    descontoPct,
    agendadoPara
  };
}

// Junta num objeto só tudo o que a tela da corrida precisa (sem passar pelo HTML)
function montarDadosPedido(p) {
  const categoria = String(p.sub_tipo_id || p.tipo || 'carro').toLowerCase();
  const distKm = Number.parseFloat(p.distancia_km ?? p.distanciaKm) || 0;
  const durMin = Math.max(1, Math.round(Number(p.duracao_min) || distKm * 2.2 || 5));

  let valorBruto = Number(p.valor_total || 0);
  if (!(valorBruto > 0) && distKm > 0) {
    valorBruto = calcularPreco(categoria, distKm).valorTotal;
  }

  const repasseNum = Number((valorBruto * fatorRepasseMotorista()).toFixed(2));

  const coordsOrig = Array.isArray(p.coordsOrigem)
    ? coordsValidas(p.coordsOrigem[0], p.coordsOrigem[1])
    : coordsValidas(p.origem_lat, p.origem_lng);
  const coordsDest = Array.isArray(p.coordsDestino)
    ? coordsValidas(p.coordsDestino[0], p.coordsDestino[1])
    : coordsValidas(p.destino_lat, p.destino_lng);

  const meta = extrairMetadadosSincronizados(p);

  return {
    id: String(p.id),
    categoria,
    preco: valorBruto,
    valorTotal: valorBruto,
    repasse: repasseNum.toFixed(2).replace('.', ','),
    origem: String(p.origem_endereco || 'Local do passageiro').slice(0, 200),
    destino: String(p.destino_endereco || 'Destino informado').slice(0, 200),
    dist: distKm > 0 ? distKm.toFixed(1) : '--',
    dur: durMin,
    coordsOrig,
    coordsDest,
    agendadoPara: meta.agendadoPara || null
  };
}

// Compatibilidade: devolve os dados da chamada a partir do botão (que só guarda o id)
export function extrairDadosDoBotao(btn) {
  const id = btn?.getAttribute?.('data-id');
  const p = id ? pedidosNaTela.get(String(id)) : null;
  return p ? montarDadosPedido(p) : null;
}

// ============================================================================
// BOTÃO ONLINE / OFFLINE
// ============================================================================
function aplicarEstadoVisualOnline(online) {
  const ativo = Boolean(online);
  estado.isOnline = ativo;
  estado.statusOnline = ativo;

  const btn = document.getElementById('btnToggleStatusOnline');
  if (btn) {
    btn.classList.add('hp-status');
    btn.classList.toggle('hp-on', ativo);
    btn.classList.toggle('hp-off', !ativo);
    btn.innerHTML = ativo
      ? '<span class="hp-dot hp-live"></span><strong>Online</strong>'
      : '<span class="hp-dot hp-idle"></span><strong>Offline</strong>';
  }
}

function obterCoordenadasAtuaisMotorista() {
  const fonte = estado.ultimaPosicao || estado.posicaoAtual || estado.coordsAtual || null;
  if (fonte && Number.isFinite(Number(fonte.lat)) && Number.isFinite(Number(fonte.lng))) {
    return { lat: Number(fonte.lat), lng: Number(fonte.lng) };
  }
  if (Array.isArray(fonte) && fonte.length === 2) {
    const latNum = Number(fonte[0]);
    const lngNum = Number(fonte[1]);
    if (Number.isFinite(latNum) && Number.isFinite(lngNum)) {
      return { lat: latNum, lng: lngNum };
    }
  }
  if (Number.isFinite(Number(estado.lat)) && Number.isFinite(Number(estado.lng))) {
    return { lat: Number(estado.lat), lng: Number(estado.lng) };
  }
  return { lat: '', lng: '' };
}

function capturarGPSFallbackSilencioso() {
  if (gpsFallbackEmAndamento || !navigator.geolocation) return;
  const atual = obterCoordenadasAtuaisMotorista();
  if (atual.lat !== '' && atual.lng !== '') return;

  gpsFallbackEmAndamento = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      gpsFallbackEmAndamento = false;
      const lat = Number(pos?.coords?.latitude);
      const lng = Number(pos?.coords?.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        estado.ultimaPosicao = { lat, lng };
        estado.posicaoAtual = { lat, lng };
      }
    },
    () => {
      gpsFallbackEmAndamento = false;
    },
    { enableHighAccuracy: false, timeout: 6000, maximumAge: 30000 }
  );
}

async function requisitarWakeLock() {
  if ('wakeLock' in navigator) {
    try {
      wakeLockSentinela = await navigator.wakeLock.request('screen');
      wakeLockSentinela.addEventListener('release', () => {
        wakeLockSentinela = null;
      });
    } catch (err) {}
  }
}

function libertarWakeLock() {
  if (wakeLockSentinela) {
    try {
      wakeLockSentinela.release();
    } catch (e) {}
    wakeLockSentinela = null;
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && estado.isOnline) {
    await requisitarWakeLock();
  }
});

function selfieTurnoValida() {
  const ultimoTs = Number(localStorage.getItem('huby_ultima_selfie_ts') || 0);
  if (!ultimoTs) return false;
  return (Date.now() - ultimoTs) < VALIDADE_SELFIE_MS;
}

function comprimirImagemArquivoParaBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Falha ao ler a foto selecionada.'));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Imagem inválida.'));
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const largura = 360;
        const altura = Math.round((img.height / img.width) * largura) || 480;
        canvas.width = largura;
        canvas.height = altura;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, largura, altura);
        resolve(canvas.toDataURL('image/jpeg', 0.72));
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function solicitarSelfieVerificacaoOnline() {
  return new Promise((resolve) => {
    document.getElementById('modalSelfieVerificacaoHUBy')?.remove();
    const dentroDoAppNativo = Boolean(window.ReactNativeWebView);

    const overlay = document.createElement('div');
    overlay.id = 'modalSelfieVerificacaoHUBy';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:100080;background:rgba(6,10,18,0.94);backdrop-filter:blur(12px);display:flex;align-items:center;justify-content:center;padding:16px;';

    overlay.innerHTML = `
      <div style="background: #0E1422; border: 1.5px solid rgba(16, 185, 129, 0.4); border-radius: 22px; width: 100%; max-width: 370px; padding: 20px; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.85); color: #FFF;">
        <div style="display: inline-block; background: rgba(16,185,129,0.15); color: #10B981; font-size: 11px; font-weight: 800; padding: 4px 12px; border-radius: 999px; margin-bottom: 8px; text-transform: uppercase;">
          🛡️ Segurança do Turno
        </div>
        <h3 style="margin: 0 0 4px; font-size: 17px; font-weight: 900;">Selfie de Verificação</h3>
        <p style="margin: 0 0 14px; font-size: 12px; color: #94A3B8; line-height: 1.4;">
          Enquadre o seu rosto no centro para confirmar sua identidade antes de ficar online.
        </p>

        <div style="position: relative; width: 220px; height: 260px; margin: 0 auto 14px; border-radius: 50%; overflow: hidden; border: 3px solid #10B981; background: #05080F; display: flex; align-items: center; justify-content: center;">
          <video id="videoSelfieMotorista" autoplay playsinline muted style="width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1);"></video>
          <img id="previewSelfieCapturada" alt="Prévia Selfie" style="display: none; width: 100%; height: 100%; object-fit: cover;">
          <div id="placeholderCameraNativa" style="display: none; flex-direction: column; align-items: center; justify-content: center; padding: 16px; color: #94A3B8;">
            <span style="font-size: 44px; margin-bottom: 6px;">🤳</span>
            <small style="font-size: 11px; font-weight: 700; color: #CBD5E1;">Toque no botão verde abaixo para abrir a câmera</small>
          </div>
        </div>

        <input type="file" id="inputSelfieNativaMobile" accept="image/*" capture="user" style="display: none;">
        <div id="statusSelfieTexto" style="font-size: 11.5px; color: #38BDF8; font-weight: 700; margin-bottom: 12px;">Iniciando câmera frontal...</div>

        <div style="display: flex; gap: 8px;">
          <button type="button" id="btnCancelarSelfieOnline" style="flex: 1; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.14); color: #CBD5E1; font-weight: 800; padding: 12px; border-radius: 12px; font-size: 13px; cursor: pointer;">Cancelar</button>
          <button type="button" id="btnCapturarSelfieOnline" disabled style="flex: 1.6; background: #10B981; border: none; color: #02261C; font-weight: 900; padding: 12px; border-radius: 12px; font-size: 13px; cursor: pointer; opacity: 0.6;">📸 Tirar Selfie</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    const video = overlay.querySelector('#videoSelfieMotorista');
    const previewImg = overlay.querySelector('#previewSelfieCapturada');
    const placeholderNativo = overlay.querySelector('#placeholderCameraNativa');
    const inputNativo = overlay.querySelector('#inputSelfieNativaMobile');
    const statusTxt = overlay.querySelector('#statusSelfieTexto');
    const btnCapturar = overlay.querySelector('#btnCapturarSelfieOnline');
    const btnCancelar = overlay.querySelector('#btnCancelarSelfieOnline');

    let streamAtivo = null;
    let modoCameraNativa = false;
    let timerFallback = null;

    const encerrarCameraEModal = (sucesso) => {
      window.__receberSelfieNativaHUBy = null;
      if (timerFallback) clearTimeout(timerFallback);
      if (streamAtivo) {
        try { streamAtivo.getTracks().forEach((t) => t.stop()); } catch (e) {}
      }
      overlay.remove();
      resolve(sucesso);
    };

    const ativarModoCameraNativa = () => {
      if (modoCameraNativa) return;
      modoCameraNativa = true;
      if (video) video.style.display = 'none';
      if (placeholderNativo) placeholderNativo.style.display = 'flex';
      if (statusTxt) {
        statusTxt.textContent = 'Pronto para tirar a selfie pela câmera do celular';
        statusTxt.style.color = '#10B981';
      }
      btnCapturar.disabled = false;
      btnCapturar.style.opacity = '1';
      btnCapturar.textContent = '📸 Abrir Câmera';
    };

    const enviarSelfieParaServidor = async (selfieBase64) => {
      // Só aceita imagem JPEG/PNG em base64
      if (!/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(String(selfieBase64 || ''))) {
        notificar('Imagem inválida. Tente tirar a selfie novamente.', 'erro');
        return;
      }

      btnCapturar.disabled = true;
      btnCapturar.textContent = 'Validando...';
      if (previewImg) {
        previewImg.src = selfieBase64;
        previewImg.style.display = 'block';
        if (video) video.style.display = 'none';
        if (placeholderNativo) placeholderNativo.style.display = 'none';
      }

      try {
        const token = localStorage.getItem('huby_token') || '';
        const resp = await fetch(`${API_URL}/api/motoristas/verificar-selfie`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ selfie_base64: selfieBase64 })
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.erro || 'Falha ao validar selfie.');

        localStorage.setItem('huby_ultima_selfie_ts', String(Date.now()));
        if (sonsHUBy?.tocarSucessoAceite) sonsHUBy.tocarSucessoAceite();
        notificar('Identidade verificada com sucesso!', 'sucesso');
        encerrarCameraEModal(true);
      } catch (err) {
        notificar(err.message || 'Erro ao enviar selfie.', 'erro');
        if (previewImg) previewImg.style.display = 'none';
        if (modoCameraNativa && placeholderNativo) placeholderNativo.style.display = 'flex';
        btnCapturar.disabled = false;
        btnCapturar.style.opacity = '1';
        btnCapturar.textContent = '📸 Tentar Novamente';
      }
    };

    window.__receberSelfieNativaHUBy = async (dataUrl) => {
      if (dataUrl) await enviarSelfieParaServidor(dataUrl);
    };

    btnCancelar.onclick = () => encerrarCameraEModal(false);

    inputNativo.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const base64 = await comprimirImagemArquivoParaBase64(file);
        await enviarSelfieParaServidor(base64);
      } catch (err) {
        notificar(err.message, 'erro');
      } finally {
        inputNativo.value = '';
      }
    });

    if (dentroDoAppNativo) {
      ativarModoCameraNativa();
    } else {
      timerFallback = setTimeout(() => {
        if (!video || !video.videoWidth) ativarModoCameraNativa();
      }, 2500);

      (async () => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          ativarModoCameraNativa();
          return;
        }
        try {
          let stream;
          try {
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
          } catch (e) {
            stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          }
          streamAtivo = stream;
          video.srcObject = stream;
          const confirmarVideoPronto = () => {
            if (modoCameraNativa) return;
            if (timerFallback) clearTimeout(timerFallback);
            video.play().catch(() => {});
            if (statusTxt) {
              statusTxt.textContent = 'Posicione o rosto dentro da moldura';
              statusTxt.style.color = '#10B981';
            }
            btnCapturar.disabled = false;
            btnCapturar.style.opacity = '1';
            btnCapturar.textContent = '📸 Tirar Selfie';
          };
          video.onloadedmetadata = confirmarVideoPronto;
          video.onplaying = confirmarVideoPronto;
        } catch (err) {
          ativarModoCameraNativa();
        }
      })();
    }

    btnCapturar.onclick = async () => {
      if (dentroDoAppNativo && window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ tipo: 'ABRIR_CAMERA_SELFIE' }));
        return;
      }
      if (modoCameraNativa || !video || !video.videoWidth) {
        inputNativo.click();
        return;
      }
      const canvas = document.createElement('canvas');
      const largura = 360;
      const altura = Math.round((video.videoHeight / video.videoWidth) * largura) || 480;
      canvas.width = largura;
      canvas.height = altura;
      const ctx = canvas.getContext('2d');
      ctx.translate(largura, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, 0, 0, largura, altura);
      await enviarSelfieParaServidor(canvas.toDataURL('image/jpeg', 0.72));
    };
  });
}

export function iniciarAlertaSonoroChamada() {
  if (intervalAlertaChamada) return;
  sonsHUBy.tocarAlertaChamada();
  intervalAlertaChamada = setInterval(() => {
    sonsHUBy.tocarAlertaChamada();
  }, 1400);
}

export function pararAlertaSonoroChamada() {
  if (intervalAlertaChamada) {
    clearInterval(intervalAlertaChamada);
    intervalAlertaChamada = null;
  }
}

// Liga/desliga o online: PRIMEIRO o servidor confirma, DEPOIS a tela muda
export async function alternarStatusOnline(forcarEstado = null) {
  if (alternandoOnline) return estado.isOnline;

  const novoStatus = typeof forcarEstado === 'boolean' ? forcarEstado : !estado.isOnline;

  if (!novoStatus && estado.pedidoAceitoAtual) {
    notificar('Finalize ou cancele a corrida atual antes de ficar offline.', 'alerta');
    return estado.isOnline;
  }

  if (novoStatus && !selfieTurnoValida()) {
    const selfieAprovada = await solicitarSelfieVerificacaoOnline();
    if (!selfieAprovada) {
      aplicarEstadoVisualOnline(false);
      renderizarRadarOffline();
      return false;
    }
  }

  const btn = document.getElementById('btnToggleStatusOnline');
  alternandoOnline = true;
  if (btn) {
    btn.disabled = true;
    btn.style.opacity = '0.7';
  }

  try {
    const token = localStorage.getItem('huby_token');
    const resp = await fetch(`${API_URL}/api/pedidos/motoristas/meu-status-online`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ online: novoStatus })
    });
    const data = await resp.json().catch(() => ({}));

       if (!resp.ok) {
      // O servidor diz que a selfie venceu (ou foi feita em outro celular): abre a selfie uma vez e tenta de novo
      if (data.precisaSelfie && novoStatus && !jaPediuSelfiePeloServidor) {
        jaPediuSelfiePeloServidor = true;
        localStorage.removeItem('huby_ultima_selfie_ts');
        notificar('📸 Faça a selfie de verificação para ficar online.', 'alerta');
        setTimeout(() => alternarStatusOnline(true), 300);
        return estado.isOnline;
      }
      notificar(data.erro || 'Não foi possível alterar seu status agora.', 'erro', 5000);
      return estado.isOnline;
    }

    jaPediuSelfiePeloServidor = false;

    const confirmado = typeof data.online === 'boolean' ? data.online : novoStatus;
    aplicarEstadoVisualOnline(confirmado);

    if (confirmado) {
      if (sonsHUBy?.tocarSucessoAceite) sonsHUBy.tocarSucessoAceite();
      await requisitarWakeLock();
      capturarGPSFallbackSilencioso();
      renderizarRadar([]);
      iniciarRadarChamadas();
      notificar('🟢 Você está online! Aguardando corridas na região.', 'sucesso');
    } else {
      libertarWakeLock();
      pararRadarChamadas();
      if (!estado.pedidoAceitoAtual) {
        limparPreVisualizacaoPresaNoMapa();
      }
      renderizarRadarOffline();
      notificar('⚪ Você ficou offline para corridas.', 'info');
    }
    return confirmado;
  } catch (err) {
    notificar('Sem conexão. Seu status NÃO foi alterado.', 'erro', 5000);
    return estado.isOnline;
  } finally {
    alternandoOnline = false;
    if (btn) {
      btn.disabled = false;
      btn.style.opacity = '1';
    }
  }
}

function lerAgendaLocal() {
  try {
    const lista = JSON.parse(localStorage.getItem('huby_motorista_agenda') || '[]');
    return Array.isArray(lista) ? lista : [];
  } catch (e) {
    return [];
  }
}

function verificarAlertasAgendamentosAceitos() {
  const agenda = lerAgendaLocal();
  if (!agenda.length) return;
  const agora = Date.now();
  let alterou = false;

  for (const item of agenda) {
    const ts = new Date(item.agendado_para).getTime();
    if (!Number.isFinite(ts)) continue;
    const diffMin = (ts - agora) / 60000;
    if (!item.notificado && diffMin <= 15 && diffMin >= -30) {
      item.notificado = true;
      alterou = true;
      if (sonsHUBy?.tocarAlertaChamada) sonsHUBy.tocarAlertaChamada();
      notificar(`⏰ AGENDAMENTO DISPONÍVEL AGORA: ${item.origem} → ${item.destino}`, 'alerta', 9000);
    }
  }

  // Limpa agendamentos que já passaram há mais de 2 horas
  const limpa = agenda.filter((item) => {
    const ts = new Date(item.agendado_para).getTime();
    return Number.isFinite(ts) && ts > agora - 2 * 60 * 60 * 1000;
  });

  if (alterou || limpa.length !== agenda.length) {
    localStorage.setItem('huby_motorista_agenda', JSON.stringify(limpa));
  }
}

// ============================================================================
// REMOVER CHAMADA INSTANTANEAMENTE QUANDO PASSAGEIRO CANCELA
// ============================================================================
function removerChamadaCanceladaInstantaneamente(pedidoId, avisar = true) {
  if (!pedidoId) return;
  const idStr = String(pedidoId);

  if (!estado.pedidosIgnorados) estado.pedidosIgnorados = new Set();
  estado.pedidosIgnorados.add(idStr);
  pedidosNaTela.delete(idStr);

  if (estado.temposPedidosTela) {
    delete estado.temposPedidosTela[idStr];
  }

  const antesAgora = ultimosPedidosAgora.length;
  const antesAgendados = ultimosPedidosAgendados.length;

  ultimosPedidosAgora = ultimosPedidosAgora.filter(p => String(p.id) !== idStr);
  ultimosPedidosAgendados = ultimosPedidosAgendados.filter(p => String(p.id) !== idStr);

  // Se o motorista estava com a pré-visualização aberta desta corrida, limpa o mapa na hora
  if (estado.pedidoEmAnalise && String(estado.pedidoEmAnalise.id) === idStr) {
    limparPreVisualizacaoPresaNoMapa();
    if (avisar) notificar('Esta chamada não está mais disponível.', 'alerta');
  } else if (avisar && (antesAgora !== ultimosPedidosAgora.length || antesAgendados !== ultimosPedidosAgendados.length)) {
    notificar('Uma chamada saiu do radar (cancelada ou já atendida).', 'info');
  }

  if (ultimosPedidosAgora.length === 0) {
    pararAlertaSonoroChamada();
  }

  estado.ultimoRenderIds = null;
  if (estado.isOnline && !estado.pedidoAceitoAtual && !estado.pedidoEmAnalise) {
    renderizarRadar();
  }
}

export function iniciarRadarChamadas() {
  solicitarPermissaoNotificacoes();

  // A tela "Corrida concluída" segura o radar; ao voltar para o radar ela deixa de valer
  if (estado.pedidoEmAnalise?.telaConcluida) estado.pedidoEmAnalise = null;

  // Botão sempre igual ao status real (ex.: ao reabrir o app, o servidor diz se está online)
  aplicarEstadoVisualOnline(estado.isOnline);

  if (!estado.isOnline) {
    renderizarRadarOffline();
    pararRadarChamadas();
    return;
  }

  capturarGPSFallbackSilencioso();
  renderizarRadar([]);
  buscarChamadasPendentes();

  if (!estado.socketRadar) {
    const ioClient = getSocketIO();
    if (ioClient) {
      const token = localStorage.getItem('huby_token');
      // Usa a conexão principal (a do mapa) quando ela já existe: uma conexão só por motorista
      estado.socketRadar = estado.socket || ioClient(API_URL, {
        auth: { token: token || '' }
      });

      estado.socketRadar.on('nova_chamada', () => {
        if (!estado.isOnline) return;
        if (!estado.pedidoAceitoAtual && !estado.pedidoEmAnalise && estado.statusAprovacaoAtual === 'aprovado') {
          buscarChamadasPendentes(true);
        }
      });

      // Passageiro cancelou: some do radar na hora
      estado.socketRadar.on('corrida_cancelada', (dados) => {
        const idCancelado = dados?.pedidoId || dados?.id;
        if (idCancelado) {
          removerChamadaCanceladaInstantaneamente(idCancelado);
        }
      });

      // Outro motorista aceitou antes: some do radar na hora
      estado.socketRadar.on('corrida_aceita', (dados) => {
        const idAceito = dados?.pedidoId || dados?.id;
        if (idAceito && (!estado.pedidoAceitoAtual || String(estado.pedidoAceitoAtual.id) !== String(idAceito))) {
          removerChamadaCanceladaInstantaneamente(idAceito, false);
        }
      });

      estado.socketRadar.on('tarifas_atualizadas', (novasTarifas) => {
        aplicarObjetoTarifas(novasTarifas);
        if (estado.isOnline && !estado.pedidoAceitoAtual && !estado.pedidoEmAnalise) {
          estado.ultimoRenderIds = null;
          buscarChamadasPendentes(false);
        }
      });

      estado.socketRadar.on('alerta_broadcast_geral', (dados) => {
        if (dados?.publico === 'todos' || dados?.publico === 'motoristas') {
          notificar(`📢 COMUNICADO: ${dados.titulo || ''} - ${dados.mensagem || ''}`, 'alerta', 6000);
        }
      });
    }
  }

  pararRadarChamadas();
  estado.intervalRadar = setInterval(() => {
    if (!estado.isOnline) {
      pararRadarChamadas();
      return;
    }
    verificarAlertasAgendamentosAceitos();
    if (!estado.pedidoAceitoAtual && !estado.pedidoEmAnalise) {
      buscarChamadasPendentes(false);
    }
  }, 3000);
}

export function pararRadarChamadas() {
  if (estado.intervalRadar) {
    clearInterval(estado.intervalRadar);
    estado.intervalRadar = null;
  }
  pararContadorChamadas();
  pararAlertaSonoroChamada();
}

function pararContadorChamadas() {
  if (intervalContadorChamadas) {
    clearInterval(intervalContadorChamadas);
    intervalContadorChamadas = null;
  }
}

function formatarReais(valor) {
  return `R$ ${Number(valor || 0).toFixed(2).replace('.', ',')}`;
}

// Atualiza o relógio e a barra do botão "Aceitar" de cada chamada na tela
function atualizarContadoresChamadas() {
  const cards = document.querySelectorAll('#listaChamadasPendentes .hp-card[data-pedido-card-id]');
  if (!cards.length) {
    pararContadorChamadas();
    return;
  }
  const agora = Date.now();
  let algumaExpirou = false;

  cards.forEach((card) => {
    const id = card.getAttribute('data-pedido-card-id');
    const inicio = estado.temposPedidosTela?.[id];
    if (!inicio) return;
    const restanteMs = Math.max(0, TEMPO_EXPIRACAO_TELA_MS - (agora - inicio));
    const fracao = restanteMs / TEMPO_EXPIRACAO_TELA_MS;
    const segundos = Math.ceil(restanteMs / 1000);

    const num = card.querySelector('[data-seg]');
    if (num) num.textContent = String(segundos);
    const arco = card.querySelector('.hp-ring-arco');
    if (arco) {
      arco.setAttribute('stroke-dashoffset', (CIRCUNFERENCIA_RELOGIO * (1 - fracao)).toFixed(1));
      arco.setAttribute('stroke', segundos <= 8 ? '#F87171' : '#10B981');
    }
    const fill = card.querySelector('.hp-fill');
    if (fill) fill.style.width = `${Math.round(fracao * 100)}%`;

    if (restanteMs <= 0) algumaExpirou = true;
  });

  if (algumaExpirou) buscarChamadasPendentes(false);
}

function iniciarContadorChamadas() {
  pararContadorChamadas();
  atualizarContadoresChamadas();
  intervalContadorChamadas = setInterval(atualizarContadoresChamadas, 1000);
}

function renderizarRadarOffline() {
  pararContadorChamadas();
  const feedEl = document.getElementById('listaChamadasPendentes');
  if (!feedEl) return;
  feedEl.style.display = 'block';
  estado.ultimoRenderIds = null;

  // Só números calculados aqui entram no HTML
  const ganhos = Number(estado.ganhosHoje) || 0;
  const meta = Number(estado.metaDiaria || localStorage.getItem('huby_meta_diaria')) || 200;
  const pctMeta = meta > 0 ? Math.min(100, Math.round((ganhos / meta) * 100)) : 0;
  const repasse = Math.max(1, Math.round(100 - taxaDoMotorista()));

  feedEl.innerHTML = `
    <div class="hp-sheet hp-rise">
      <div>
        <h2 class="hp-title hp-display">Você está offline</h2>
        <p class="hp-sub">Fique online para receber chamadas perto de você.</p>
      </div>
      <div class="hp-stats">
        <div class="hp-stat"><small>Hoje</small><strong>${escaparHTML(formatarReais(ganhos))}</strong></div>
        <div class="hp-stat"><small>Meta</small><strong style="color:#10B981;">${escaparHTML(pctMeta)}%</strong></div>
        <div class="hp-stat"><small>Você recebe</small><strong>${escaparHTML(repasse)}%</strong></div>
      </div>
      <button type="button" id="btnFicarOnlineDock" class="hp-btn hp-btn-primary">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#04261B" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M12 3v8M6.3 7.3a8 8 0 1 0 11.4 0"></path></svg>
        Ficar online
      </button>
    </div>
  `;

  feedEl.querySelector('#btnFicarOnlineDock')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await alternarStatusOnline(true);
    } finally {
      if (document.body.contains(btn)) btn.disabled = false;
    }
  });
}

export async function buscarChamadasPendentes(tocarSomForcado = false) {
  if (!estado.isOnline) {
    pararAlertaSonoroChamada();
    renderizarRadarOffline();
    return;
  }

  if (estado.pedidoAceitoAtual || estado.pedidoEmAnalise) {
    pararAlertaSonoroChamada();
    return;
  }

  const token = localStorage.getItem('huby_token');
  if (!token) return;

  try {
    const cat = estado.categoriaMotorista || 'carro';
    const aceitaEntrega = Boolean(estado.aceitaEntrega);
    const { lat, lng } = obterCoordenadasAtuaisMotorista();

    const resp = await fetch(
      `${API_URL}/api/pedidos/pendentes?categoria=${encodeURIComponent(cat)}&aceitaEntrega=${aceitaEntrega}&lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}&t=${Date.now()}`,
      {
        cache: 'no-store',
        headers: { 'Authorization': `Bearer ${token}` }
      }
    );

    if (!resp.ok) {
      ultimosPedidosAgora = [];
      ultimosPedidosAgendados = [];
      pedidosNaTela.clear();
      pararAlertaSonoroChamada();
      renderizarRadar([]);
      return;
    }

    const pedidos = await resp.json();
    const agora = Date.now();
    if (!estado.temposPedidosTela) estado.temposPedidosTela = {};

    const agoraList = [];
    const agendadosList = [];

    if (Array.isArray(pedidos)) {
      for (const p of pedidos) {
        if (!p || p.id === undefined || p.id === null) continue;
        const idStr = String(p.id);
        if (estado.pedidosIgnorados?.has(idStr)) continue;

        const meta = extrairMetadadosSincronizados(p);
        if (meta.agendadoPara) {
          agendadosList.push(p);
          continue;
        }

        if (typeof window.pedidoCompativelComRotaCasa === 'function') {
          if (!window.pedidoCompativelComRotaCasa(p)) continue;
        }

        if (!estado.temposPedidosTela[idStr]) {
          estado.temposPedidosTela[idStr] = agora;
        }

        const tempoQuePassou = agora - estado.temposPedidosTela[idStr];
        if (tempoQuePassou >= TEMPO_EXPIRACAO_TELA_MS) {
          if (!estado.pedidosIgnorados) estado.pedidosIgnorados = new Set();
          estado.pedidosIgnorados.add(idStr);
          continue;
        }

        agoraList.push(p);
      }
    }

    ultimosPedidosAgora = agoraList;
    ultimosPedidosAgendados = agendadosList;

    pedidosNaTela.clear();
    [...agoraList, ...agendadosList].forEach((p) => pedidosNaTela.set(String(p.id), p));

    const idsCombinados = `${abaRadarAtual}|${agoraList.map(p => p.id).join(',')}|${agendadosList.map(p => p.id).join(',')}`;

    if (agoraList.length === 0) {
      pararAlertaSonoroChamada();
    } else if (estado.ultimoRenderIds !== idsCombinados || tocarSomForcado) {
      iniciarAlertaSonoroChamada();
      dispararNotificacaoNovaChamada(agoraList.length);
    }

    if (estado.ultimoRenderIds !== idsCombinados || tocarSomForcado) {
      estado.ultimoRenderIds = idsCombinados;
      renderizarRadar();
    }
  } catch (err) {
    // Sem rede: mantém o que já está na tela em vez de apagar tudo
  }
}

function renderizarCardPedidoMotorista(p, ehAgendado = false) {
  const agora = Date.now();
  const meta = extrairMetadadosSincronizados(p);
  const dados = montarDadosPedido(p);

  const idAttr = escaparHTML(dados.id);
  const rotuloCategoria = escaparHTML(String(p.sub_tipo_label || 'HUBy').slice(0, 40));
  const origem = escaparHTML(dados.origem);
  const destino = escaparHTML(dados.destino);
  const distNum = Number.parseFloat(dados.dist);
  const distTxt = Number.isFinite(distNum) && distNum > 0 ? `${distNum.toFixed(1).replace('.', ',')} km` : '-- km';
  const durTxt = `${escaparHTML(dados.dur)} min`;
  const precoTxt = escaparHTML(formatarReais(dados.preco));
  const repasseTxt = `R$ ${escaparHTML(dados.repasse)}`;
  const porKm = Number.isFinite(distNum) && distNum > 0 && dados.preco > 0
    ? ` · ${escaparHTML(formatarReais(dados.preco / distNum))}/km`
    : '';

  const dataAgObj = meta.agendadoPara ? new Date(meta.agendadoPara) : null;
  const dataAgValida = dataAgObj && Number.isFinite(dataAgObj.getTime()) ? dataAgObj : null;
  const agendadoDisponivelAgora = dataAgValida ? (dataAgValida.getTime() - agora <= 15 * 60 * 1000) : false;

  const chipAgendado = dataAgValida
    ? `<span class="hp-chip hp-chip-amber">⏰ ${escaparHTML(dataAgValida.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }))}</span>`
    : '';

  const descontoTxt = meta.descontoPct > 0 ? ` (-${escaparHTML(Math.round(meta.descontoPct))}%)` : '';
  const cupomHTML = meta.cupom
    ? `<div class="hp-note hp-note-green">🏷️ Cupom aplicado: ${escaparHTML(meta.cupom)}${descontoTxt}</div>`
    : '';
  const obsHTML = meta.obs
    ? `<div class="hp-note hp-note-blue">📝 Obs. do passageiro: ${escaparHTML(meta.obs)}</div>`
    : '';

  const inicio = estado.temposPedidosTela?.[dados.id] || agora;
  const fracao = Math.max(0, Math.min(1, (TEMPO_EXPIRACAO_TELA_MS - (agora - inicio)) / TEMPO_EXPIRACAO_TELA_MS));
  const segundos = Math.ceil((fracao * TEMPO_EXPIRACAO_TELA_MS) / 1000);
  const offset = (CIRCUNFERENCIA_RELOGIO * (1 - fracao)).toFixed(1);

  const relogioHTML = ehAgendado ? '' : `
    <div class="hp-ring" aria-label="Tempo para aceitar">
      <svg width="52" height="52" viewBox="0 0 52 52" aria-hidden="true">
        <circle cx="26" cy="26" r="22" stroke="#1F2A3B" stroke-width="5" fill="none"></circle>
        <circle class="hp-ring-arco" cx="26" cy="26" r="22" stroke="${segundos <= 8 ? '#F87171' : '#10B981'}" stroke-width="5" fill="none" stroke-linecap="round" stroke-dasharray="${CIRCUNFERENCIA_RELOGIO}" stroke-dashoffset="${offset}"></circle>
      </svg>
      <b data-seg>${segundos}</b>
    </div>`;

  const botaoAcaoHTML = ehAgendado
    ? `<button type="button" class="hp-btn hp-accept hp-amber btn-accept-scheduled" data-id="${idAttr}">
        <span class="hp-lbl">${agendadoDisponivelAgora ? 'Iniciar corrida agendada' : 'Aceitar agendamento'}</span>
      </button>`
    : `<button type="button" class="hp-btn hp-accept btn-accept-order" data-id="${idAttr}">
        <span class="hp-fill" style="width: ${Math.round(fracao * 100)}%;"></span>
        <span class="hp-lbl">Aceitar corrida
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#04261B" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"></path></svg>
        </span>
      </button>`;

  return `
    <div class="hp-card hp-rise order-card" data-pedido-card-id="${idAttr}">
      <div class="hp-card-head">
        <div class="hp-chips"><span class="hp-chip">${rotuloCategoria}</span>${chipAgendado}</div>
        ${relogioHTML}
      </div>

      <div class="hp-price hp-display">${precoTxt}</div>
      <div class="hp-earn">Você recebe <b>${repasseTxt}</b>${porKm}</div>

      <div class="hp-route btn-ver-rota-pedido" data-id="${idAttr}" role="button" tabindex="0" aria-label="Ver a rota no mapa">
        <div class="hp-route-line"><span class="a"></span><span class="l"></span><span class="b"></span></div>
        <div class="hp-route-txt">
          <div><small>Embarque</small><span>${origem}</span></div>
          <div><small>Viagem de <b>${escaparHTML(distTxt)} · ${durTxt}</b></small><span>${destino}</span></div>
        </div>
      </div>

      ${cupomHTML}
      ${obsHTML}

      <div class="hp-actions">
        <button type="button" class="hp-btn hp-btn-icon btn-dispensar-pedido" data-id="${idAttr}" aria-label="Recusar chamada">✕</button>
        ${botaoAcaoHTML}
      </div>
    </div>
  `;
}

// Confere no servidor se a chamada ainda está livre antes de abrir a prévia
async function chamadaAindaDisponivel(pedidoId) {
  try {
    const token = localStorage.getItem('huby_token') || '';
    const chk = await fetch(`${API_URL}/api/pedidos/${encodeURIComponent(pedidoId)}/status?t=${Date.now()}`, {
      cache: 'no-store',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
    if (chk.status === 404) return false;
    if (!chk.ok) return true; // na dúvida, deixa abrir: o aceite final é sempre conferido pelo servidor
    const st = await chk.json();
    const s = String(st.status || '').toLowerCase();
    if (!s) return true;
    return STATUS_AINDA_DISPONIVEL.includes(s) && !st.motorista_id;
  } catch (e) {
    return true;
  }
}

function renderizarRadar(listaForcada = null) {
  const feedEl = document.getElementById('listaChamadasPendentes');
  if (!feedEl) return;
  feedEl.style.display = 'block';

  if (!estado.isOnline) {
    renderizarRadarOffline();
    return;
  }

  // Durante uma corrida (ou prévia) o painel pertence à tela da corrida
  if (estado.pedidoAceitoAtual || estado.pedidoEmAnalise) return;

  if (Array.isArray(listaForcada) && listaForcada.length === 0 && ultimosPedidosAgora.length === 0 && ultimosPedidosAgendados.length === 0) {
    estado.ultimoRenderIds = null;
  }

  const qtdAgora = ultimosPedidosAgora.length;
  const qtdAgendados = ultimosPedidosAgendados.length;

  const navAbasHTML = `
    <div class="hp-tabs" style="margin-bottom: 10px;">
      <button type="button" id="tabRadarAgora" class="hp-btn hp-tab ${abaRadarAtual === 'agora' ? 'hp-tab-on' : ''}">Agora (${qtdAgora})</button>
      <button type="button" id="tabRadarAgendados" class="hp-btn hp-tab ${abaRadarAtual === 'agendados' ? 'hp-tab-on hp-tab-amber' : ''}">Agendados (${qtdAgendados})</button>
    </div>
  `;

  const listaExibir = abaRadarAtual === 'agendados' ? ultimosPedidosAgendados : ultimosPedidosAgora;

  let corpoHTML = '';
  if (listaExibir.length === 0 && abaRadarAtual === 'agendados') {
    corpoHTML = `
      <div class="hp-sheet hp-stg">
        <p class="hp-sub" style="text-align:center; padding: 10px 0;">Nenhuma corrida agendada no momento.</p>
      </div>
    `;
  } else if (listaExibir.length === 0) {
    corpoHTML = `
      <div class="hp-sheet hp-stg">
        <div class="hp-sheet-head">
          <div>
            <h2 class="hp-title hp-display" style="font-size:18px;">Procurando corridas</h2>
            <p class="hp-sub">Você recebe um aviso assim que aparecer uma chamada.</p>
          </div>
          <button type="button" id="btnFicarOfflineDock" class="hp-btn hp-btn-danger">Ficar offline</button>
        </div>
        <div class="hp-track"><span></span></div>
      </div>
    `;
  } else {
    corpoHTML = listaExibir.map((p) => renderizarCardPedidoMotorista(p, abaRadarAtual === 'agendados')).join('');
  }

  // As abas só aparecem quando há corrida agendada (ou quando o motorista está vendo os agendados)
  const mostrarAbas = qtdAgendados > 0 || abaRadarAtual === 'agendados';
  feedEl.innerHTML = (mostrarAbas ? navAbasHTML : '') + corpoHTML;

  feedEl.querySelector('#btnFicarOfflineDock')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await alternarStatusOnline(false);
    } finally {
      if (document.body.contains(btn)) btn.disabled = false;
    }
  });

  // Tocar na rota mostra o caminho no mapa antes de decidir
  feedEl.querySelectorAll('.btn-ver-rota-pedido').forEach((el) => {
    const abrirPrevia = async () => {
      const dadosExtraidos = extrairDadosDoBotao(el);
      if (!dadosExtraidos) return;
      pararAlertaSonoroChamada();
      const disponivel = await chamadaAindaDisponivel(dadosExtraidos.id);
      if (!disponivel) {
        removerChamadaCanceladaInstantaneamente(dadosExtraidos.id, false);
        notificar('Esta chamada já foi cancelada ou atendida.', 'alerta');
        return;
      }
      preVisualizarRotaPedido(dadosExtraidos);
    };
    el.addEventListener('click', abrirPrevia);
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); abrirPrevia(); }
    });
  });

  if (abaRadarAtual === 'agora' && listaExibir.length > 0) iniciarContadorChamadas();
  else pararContadorChamadas();

  feedEl.querySelector('#tabRadarAgora')?.addEventListener('click', () => {
    abaRadarAtual = 'agora';
    estado.ultimoRenderIds = null;
    renderizarRadar();
  });

  feedEl.querySelector('#tabRadarAgendados')?.addEventListener('click', () => {
    abaRadarAtual = 'agendados';
    estado.ultimoRenderIds = null;
    renderizarRadar();
  });

  feedEl.querySelectorAll('.btn-dispensar-pedido').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      if (!estado.pedidosIgnorados) estado.pedidosIgnorados = new Set();
      estado.pedidosIgnorados.add(String(id));
      pedidosNaTela.delete(String(id));
      buscarChamadasPendentes(false);
    });
  });

  feedEl.querySelectorAll('.btn-accept-order').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const dadosExtraidos = extrairDadosDoBotao(btn);
      if (!dadosExtraidos) {
        notificar('Esta chamada não está mais disponível.', 'alerta');
        buscarChamadasPendentes(false);
        return;
      }

      btn.disabled = true;
      pararAlertaSonoroChamada();
      const lbl = btn.querySelector('.hp-lbl');
      if (lbl) lbl.textContent = 'Confirmando...';

      const disponivel = await chamadaAindaDisponivel(dadosExtraidos.id);
      if (!disponivel) {
        removerChamadaCanceladaInstantaneamente(dadosExtraidos.id, false);
        notificar('Esta chamada já foi cancelada ou atendida.', 'alerta');
        return;
      }

      // Aceita direto: o servidor confirma; se outro motorista pegou antes, volta ao radar
      estado.pedidoEmAnalise = dadosExtraidos;
      pararRadarChamadas();
      await aceitarCorrida(dadosExtraidos);
    });
  });

  feedEl.querySelectorAll('.btn-accept-scheduled').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const dadosExtraidos = extrairDadosDoBotao(btn);
      if (!dadosExtraidos) {
        notificar('Este agendamento não está mais disponível.', 'alerta');
        buscarChamadasPendentes(false);
        return;
      }

      const dataAg = dadosExtraidos.agendadoPara ? new Date(dadosExtraidos.agendadoPara) : null;
      const dataValida = dataAg && Number.isFinite(dataAg.getTime()) ? dataAg : null;
      const disponivelAgora = dataValida ? (dataValida.getTime() - Date.now() <= 15 * 60 * 1000) : true;

      if (disponivelAgora) {
        btn.disabled = true;
        const disponivel = await chamadaAindaDisponivel(dadosExtraidos.id);
        if (!disponivel) {
          removerChamadaCanceladaInstantaneamente(dadosExtraidos.id, false);
          notificar('Este agendamento já foi cancelado ou atendido.', 'alerta');
          return;
        }
        sonsHUBy.tocarSucessoAceite();
        preVisualizarRotaPedido(dadosExtraidos);
        return;
      }

      // Lembrete local: o motorista é avisado 15 min antes (a corrida só é dele quando aceitar de fato)
      const agenda = lerAgendaLocal();
      if (!agenda.some(a => String(a.id) === String(dadosExtraidos.id))) {
        agenda.push({
          id: dadosExtraidos.id,
          origem: dadosExtraidos.origem,
          destino: dadosExtraidos.destino,
          agendado_para: dadosExtraidos.agendadoPara,
          notificado: false
        });
        localStorage.setItem('huby_motorista_agenda', JSON.stringify(agenda.slice(-30)));
      }

      if (!estado.pedidosIgnorados) estado.pedidosIgnorados = new Set();
      estado.pedidosIgnorados.add(String(dadosExtraidos.id));

      sonsHUBy.tocarSucessoAceite();
      const horaFmt = dataValida ? dataValida.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      notificar(`📅 Lembrete salvo para ${horaFmt}! Avisaremos 15 min antes para você aceitar a corrida.`, 'sucesso', 5000);
      buscarChamadasPendentes(false);
    });
  });
}

export function solicitarPermissaoNotificacoes() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch?.(() => {});
  }
}

export function dispararNotificacaoNovaChamada(qtd) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (!estado.isOnline) return;

  if (document.visibilityState === 'hidden') {
    const titulo = '🚘 HUBy: Nova corrida disponível!';
    const opcoes = {
      body: `${Number(qtd) || 1} chamada(s) aguardando atendimento. Toque para aceitar.`,
      icon: './assets/icons/icon-192.png',
      vibrate: [300, 150, 300],
      tag: 'nova-chamada-huby',
      renotify: true,
      data: { url: './motorista.html' }
    };
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.ready.then((reg) => reg.showNotification(titulo, opcoes)).catch(() => {});
      } else {
        new Notification(titulo, opcoes);
      }
    } catch (e) {}
  }
}