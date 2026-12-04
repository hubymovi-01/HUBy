// js/motorista/conectar-mercadopago.js
// ============================================================================
// Conexão da conta Mercado Pago do motorista (split de pagamentos)
// - Mostra um aviso no app do motorista quando a conta não está conectada
// - Botão "Conectar Mercado Pago" abre a página oficial do Mercado Pago
// - Se o servidor recusar ficar online por falta da conexão, abre este aviso
// ============================================================================
import { API_URL } from '../config.js';

const token = () => localStorage.getItem('huby_token') || '';
let statusAtual = null;

function injetarEstilos() {
  if (document.getElementById('estiloConexaoMP')) return;
  const css = document.createElement('style');
  css.id = 'estiloConexaoMP';
  css.textContent = `
    #avisoConexaoMP { position: fixed; left: 12px; right: 12px; bottom: calc(14px + env(safe-area-inset-bottom)); z-index: 9000;
      background: #0F172A; border: 1px solid rgba(0,158,227,0.55); border-radius: 18px; padding: 16px;
      box-shadow: 0 18px 50px rgba(0,0,0,0.55); color: #F1F5F9; font-family: inherit; max-width: 520px; margin: 0 auto; }
    #avisoConexaoMP h4 { margin: 0 0 6px; font-size: 16px; }
    #avisoConexaoMP p { margin: 0 0 12px; font-size: 13px; color: #94A3B8; line-height: 1.45; }
    #avisoConexaoMP .mp-botoes { display: flex; gap: 8px; }
    #avisoConexaoMP button { border: none; border-radius: 12px; padding: 12px 14px; font-weight: 800; font-size: 14px; cursor: pointer; font-family: inherit; }
    #avisoConexaoMP .mp-conectar { flex: 1; background: #009EE3; color: #fff; }
    #avisoConexaoMP .mp-depois { background: rgba(255,255,255,0.06); color: #CBD5E1; }
    #avisoConexaoMP .mp-erro { color: #F87171; font-size: 12px; margin-top: 8px; min-height: 14px; }
  `;
  document.head.appendChild(css);
}

function fecharAviso() {
  document.getElementById('avisoConexaoMP')?.remove();
}

async function abrirConexao(botao) {
  const erroEl = document.getElementById('mpErroConexao');
  try {
    if (botao) {
      botao.disabled = true;
      botao.textContent = 'Abrindo o Mercado Pago...';
    }
    const resp = await fetch(`${API_URL}/api/mp-oauth/link`, { headers: { Authorization: `Bearer ${token()}` } });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok || !dados.url) throw new Error(dados.erro || 'Não foi possível abrir o Mercado Pago agora.');
    window.location.href = dados.url;
  } catch (err) {
    if (erroEl) erroEl.textContent = err.message;
    if (botao) {
      botao.disabled = false;
      botao.textContent = 'Conectar Mercado Pago';
    }
  }
}

function mostrarAviso(obrigatorio) {
  if (document.getElementById('avisoConexaoMP')) return;
  injetarEstilos();
  const box = document.createElement('div');
  box.id = 'avisoConexaoMP';
  box.innerHTML = `
    <h4>💳 Conecte sua conta Mercado Pago</h4>
    <p>${obrigatorio
      ? 'Para ficar online, conecte sua conta Mercado Pago. O valor das corridas pagas por Pix cai direto nela, sem esperar repasse.'
      : 'Conecte sua conta Mercado Pago para receber as corridas pagas por Pix direto nela, sem esperar repasse.'}
      Não tem conta? Crie grátis no app do Mercado Pago.</p>
    <div class="mp-botoes">
      <button type="button" class="mp-conectar" id="mpBotaoConectar">Conectar Mercado Pago</button>
      <button type="button" class="mp-depois" id="mpBotaoDepois">Depois</button>
    </div>
    <div class="mp-erro" id="mpErroConexao"></div>
  `;
  document.body.appendChild(box);
  document.getElementById('mpBotaoConectar').addEventListener('click', (e) => abrirConexao(e.currentTarget));
  document.getElementById('mpBotaoDepois').addEventListener('click', fecharAviso);
}

async function verificarStatus() {
  if (!token()) return;
  try {
    const resp = await fetch(`${API_URL}/api/mp-oauth/status`, { headers: { Authorization: `Bearer ${token()}` } });
    if (!resp.ok) return;
    statusAtual = await resp.json();
    if (statusAtual.configurado && statusAtual.ativo && !statusAtual.conectado) {
      mostrarAviso(statusAtual.obrigatorio);
    } else {
      fecharAviso();
    }
  } catch (e) {}
}

// Se o servidor recusar "ficar online" por falta do Mercado Pago, mostra o aviso na hora
(function vigiarFicarOnline() {
  if (window.__hubyVigiaMP) return;
  window.__hubyVigiaMP = true;
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const resposta = await fetchOriginal(...args);
    try {
      const url = String(args[0]?.url || args[0] || '');
      if (resposta.status === 403 && /status-online/.test(url)) {
        resposta.clone().json().then((d) => {
          if (d?.precisaMercadoPago) mostrarAviso(true);
        }).catch(() => {});
      }
    } catch (e) {}
    return resposta;
  };
})();

window.hubyConectarMercadoPago = () => abrirConexao(null);

// Ao voltar do Mercado Pago para o app, confere de novo
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') verificarStatus();
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(verificarStatus, 1500));
} else {
  setTimeout(verificarStatus, 1500);
}