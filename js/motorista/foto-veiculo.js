// js/motorista/foto-veiculo.js
// ============================================================================
// Foto do veículo (com a placa visível) no app do motorista
// - Mostra no menu lateral, em "Veículo Cadastrado", se a foto está aprovada,
//   em análise, recusada ou se ainda falta enviar
// - Botão para tirar/enviar a foto; a IA do servidor confere a placa
// - O passageiro vê esta foto quando o motorista aceita a corrida
// ============================================================================
import { API_URL } from '../config.js';
import { notificar } from '../util/alertas-huby.js';

const token = () => localStorage.getItem('huby_token') || '';
let enviando = false;

function injetarEstilos() {
  if (document.getElementById('estiloFotoVeiculo')) return;
  const css = document.createElement('style');
  css.id = 'estiloFotoVeiculo';
  css.textContent = `
    #cardFotoVeiculoMotorista { margin-top: 12px; }
    .fv-caixa { border-radius: 12px; padding: 12px; font-size: 12px; line-height: 1.45; }
    .fv-caixa strong { display: block; font-size: 13px; margin-bottom: 3px; }
    .fv-caixa p { margin: 0 0 10px; color: #CBD5E1; }
    .fv-falta { background: rgba(245,158,11,0.12); border: 1px solid rgba(245,158,11,0.4); }
    .fv-falta strong { color: #FBBF24; }
    .fv-recusada { background: rgba(239,68,68,0.1); border: 1px solid rgba(239,68,68,0.4); }
    .fv-recusada strong { color: #F87171; }
    .fv-pendente { background: rgba(56,189,248,0.1); border: 1px solid rgba(56,189,248,0.35); }
    .fv-pendente strong { color: #38BDF8; }
    .fv-aprovada { background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.35); }
    .fv-aprovada strong { color: #10B981; }
    .fv-botao { display: block; box-sizing: border-box; width: 100%; text-align: center; border: none; border-radius: 10px;
      padding: 11px; font-weight: 900; font-size: 13px; cursor: pointer; background: #10B981; color: #02261C; font-family: inherit; }
    .fv-input { display: none; }
    .fv-botao.fv-secundario { background: rgba(255,255,255,0.07); color: #F8FAFC; border: 1px solid rgba(255,255,255,0.14); }
    .fv-botao.fv-ocupado { opacity: 0.6; pointer-events: none; }
    @keyframes fvGira { to { transform: rotate(360deg); } }
    .fv-girando { display: inline-block; width: 12px; height: 12px; border: 2px solid currentColor; border-right-color: transparent;
      border-radius: 50%; animation: fvGira .8s linear infinite; vertical-align: -2px; margin-right: 6px; }
  `;
  document.head.appendChild(css);
}

// Monta a caixa só com textContent (nada vindo do servidor vira HTML)
function desenhar({ classe, titulo, texto, rotuloBotao, botaoSecundario }) {
  const alvo = document.getElementById('cardFotoVeiculoMotorista');
  if (!alvo) return;
  alvo.textContent = '';

  const caixa = document.createElement('div');
  caixa.className = `fv-caixa ${classe}`;

  const t = document.createElement('strong');
  t.textContent = titulo;
  caixa.appendChild(t);

  const p = document.createElement('p');
  p.textContent = texto;
  caixa.appendChild(p);

  if (rotuloBotao && dentroDoAppNativo()) {
    // Dentro do app (Expo): quem abre a câmera é o próprio app do celular
    const botao = document.createElement('button');
    botao.type = 'button';
    botao.id = 'btnEnviarFotoVeiculo';
    botao.className = `fv-botao${botaoSecundario ? ' fv-secundario' : ''}`;

    const rotulo = document.createElement('span');
    rotulo.className = 'fv-rotulo';
    rotulo.textContent = rotuloBotao;
    botao.appendChild(rotulo);

    botao.addEventListener('click', () => {
      if (enviando) return;
      window.ReactNativeWebView.postMessage(JSON.stringify({ tipo: 'ABRIR_CAMERA_VEICULO' }));
    });
    caixa.appendChild(botao);
  } else if (rotuloBotao) {
    // No navegador: o botão é um <label> com o campo de foto dentro (igual ao cadastro)
    const botao = document.createElement('label');
    botao.id = 'btnEnviarFotoVeiculo';
    botao.className = `fv-botao${botaoSecundario ? ' fv-secundario' : ''}`;

    const rotulo = document.createElement('span');
    rotulo.className = 'fv-rotulo';
    rotulo.textContent = rotuloBotao;
    botao.appendChild(rotulo);

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.setAttribute('capture', 'environment');
    input.className = 'fv-input';
    input.addEventListener('change', () => {
      const arquivo = input.files && input.files[0];
      if (arquivo) enviarFoto(arquivo);
      input.value = '';
    });
    botao.appendChild(input);

    caixa.appendChild(botao);
  }

  alvo.appendChild(caixa);
}

function mostrarStatus(perfil = {}) {
  const status = String(perfil.veiculo_foto_status || 'sem_foto').toLowerCase();
  const temFoto = perfil.tem_foto_veiculo === true;

  if (status === 'aprovada' && temFoto) {
    desenhar({
      classe: 'fv-aprovada',
      titulo: '✅ Foto do veículo aprovada',
      texto: 'O passageiro vê esta foto e a placa quando você aceita a corrida.',
      rotuloBotao: '📸 Trocar foto do veículo',
      botaoSecundario: true
    });
  } else if (status === 'pendente') {
    desenhar({
      classe: 'fv-pendente',
      titulo: '⏳ Foto em análise',
      texto: temFoto
        ? 'Recebemos a foto nova. Enquanto ela é conferida, o passageiro continua vendo a foto anterior.'
        : 'Recebemos a sua foto. Ela é conferida em alguns minutos.',
      rotuloBotao: '📸 Enviar outra foto',
      botaoSecundario: true
    });
  } else if (status === 'recusada') {
    desenhar({
      classe: 'fv-recusada',
      titulo: '❌ Foto recusada',
      texto: perfil.veiculo_foto_motivo
        ? String(perfil.veiculo_foto_motivo)
        : 'A foto não passou na conferência. Tire outra com a placa inteira aparecendo.',
      rotuloBotao: '📸 Tirar nova foto'
    });
  } else {
    desenhar({
      classe: 'fv-falta',
      titulo: '📷 Falta a foto do seu veículo',
      texto: 'Por segurança, o passageiro vê a foto do carro e a placa antes de embarcar. Carro: tire de frente. Moto: tire de trás. A placa precisa aparecer inteira.',
      rotuloBotao: '📸 Tirar foto do veículo'
    });
  }
}

async function carregarStatus(avisarSeFaltar = false) {
  if (!token()) return;
  try {
    const res = await fetch(`${API_URL}/api/auth/perfil`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token()}` }
    });
    if (!res.ok) return;
    const perfil = await res.json();
    mostrarStatus(perfil);

    // Lembrete uma vez por dia para quem ainda não enviou
    const status = String(perfil.veiculo_foto_status || 'sem_foto').toLowerCase();
    if (avisarSeFaltar && (status === 'sem_foto' || status === 'recusada')) {
      const hoje = new Date().toISOString().slice(0, 10);
      if (localStorage.getItem('huby_lembrete_foto_veiculo') !== hoje) {
        localStorage.setItem('huby_lembrete_foto_veiculo', hoje);
        setTimeout(() => {
          notificar('📷 Envie a foto do seu veículo com a placa visível. Toque na sua foto (menu) → Veículo Cadastrado.', 'alerta', 9000);
        }, 4000);
      }
    }
  } catch (e) {}
}

// Está rodando dentro do app HUBy (Expo / WebView)?
function dentroDoAppNativo() {
  return Boolean(window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function');
}

// Reduz a foto (no máximo 1100 px) e devolve em JPEG.
// Aceita um arquivo (navegador) ou uma foto já em texto "data:image/..." (vinda do app).
function comprimirFoto(arquivo) {
  return new Promise((resolve, reject) => {
    const ehTextoDeImagem = typeof arquivo === 'string' && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(arquivo);
    if (!ehTextoDeImagem && (!arquivo || !String(arquivo.type || '').startsWith('image/'))) {
      reject(new Error('Escolha uma foto (imagem).'));
      return;
    }
    const desenhar = (fonte) => {
      const img = new Image();
      img.onload = () => {
        const MAX = 1100;
        let w = img.width;
        let h = img.height;
        if (w > h && w > MAX) { h *= MAX / w; w = MAX; }
        else if (h >= w && h > MAX) { w *= MAX / h; h = MAX; }
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w);
        canvas.height = Math.round(h);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = () => reject(new Error('Não foi possível ler esta foto. Tente outra.'));
      img.src = fonte;
    };
    if (ehTextoDeImagem) {
      desenhar(arquivo);
      return;
    }
    const leitor = new FileReader();
    leitor.onload = (ev) => desenhar(ev.target.result);
    leitor.onerror = () => reject(new Error('Não foi possível ler esta foto. Tente outra.'));
    leitor.readAsDataURL(arquivo);
  });
}

async function enviarFoto(arquivo) {
  if (enviando) return;
  enviando = true;

  const botao = document.getElementById('btnEnviarFotoVeiculo');
  const rotulo = botao?.querySelector('.fv-rotulo');
  if (botao && rotulo) {
    botao.classList.add('fv-ocupado');
    rotulo.textContent = '';
    const gira = document.createElement('span');
    gira.className = 'fv-girando';
    rotulo.appendChild(gira);
    rotulo.appendChild(document.createTextNode('Conferindo a foto...'));
  }

  try {
    const foto = await comprimirFoto(arquivo);
    const res = await fetch(`${API_URL}/api/auth/motorista/foto-veiculo`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token()}`
      },
      body: JSON.stringify({ foto_veiculo_url: foto })
    });
    const dados = await res.json().catch(() => ({}));

    if (!res.ok) {
      notificar(dados.erro || 'Não foi possível enviar a foto. Tente de novo.', 'erro', 8000);
    } else if (dados.status === 'aprovada') {
      notificar(dados.mensagem || '✅ Foto do veículo aprovada!', 'sucesso', 6000);
    } else {
      notificar(dados.mensagem || '⏳ Foto recebida. Ela será conferida em alguns minutos.', 'info', 7000);
    }
  } catch (err) {
    notificar(err?.message || 'Falha de conexão ao enviar a foto.', 'erro');
  } finally {
    enviando = false;
    carregarStatus(false);
  }
}

function iniciar() {
  injetarEstilos();

  // Foto tirada pela câmera do app (Expo) chega aqui
  window.__receberFotoVeiculoNativaHUBy = (fotoDataUrl) => {
    if (typeof fotoDataUrl === 'string') enviarFoto(fotoDataUrl);
  };

  carregarStatus(true);

  // Atualiza o status sempre que o menu lateral é aberto
  document.getElementById('btnAbrirDrawerPerfil')?.addEventListener('click', () => carregarStatus(false));
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', iniciar);
} else {
  iniciar();
}