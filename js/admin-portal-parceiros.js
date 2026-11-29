// ============================================================================
// PAINEL ADMIN • PORTAL DO PARCEIRO
// Controla a página anuncie.html: contato, textos e pacotes de banner.
// Aparece no topo da aba "Patrocinadores & Banners".
// ============================================================================
import { API_URL } from './config.js';

const MAX_PACOTES = 4;
let pacotes = [];

const $ = (id) => document.getElementById(id);

function token() {
  return localStorage.getItem('huby_token') || '';
}

function injetarEstilos() {
  if ($('estiloPortalParceiros')) return;
  const css = document.createElement('style');
  css.id = 'estiloPortalParceiros';
  css.textContent = `
    #painelPortalParceiros { margin-bottom: 18px; }
    #painelPortalParceiros .pp-topo { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap; }
    #painelPortalParceiros .pp-link { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
    #painelPortalParceiros .pp-link a { color:#38BDF8; font-size:12px; font-weight:800; text-decoration:none; }
    #painelPortalParceiros .pp-grade { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
    #painelPortalParceiros .pp-bloco { background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:14px; padding:14px; }
    #painelPortalParceiros .pp-bloco h4 { margin:0 0 10px; font-size:13px; color:#F1F5F9; }
    #painelPortalParceiros .pp-chave { display:flex; justify-content:space-between; align-items:center; gap:10px; font-size:13px; color:#E2E8F0; padding:8px 0; cursor:pointer; }
    #painelPortalParceiros .pp-chave input { width:20px; height:20px; accent-color:#10B981; flex-shrink:0; }
    #painelPortalParceiros .pp-pacotes { display:grid; grid-template-columns:repeat(auto-fill, minmax(260px, 1fr)); gap:12px; }
    #painelPortalParceiros .pp-pacote { background:rgba(16,185,129,0.05); border:1px solid rgba(16,185,129,0.25); border-radius:14px; padding:12px; }
    #painelPortalParceiros .pp-pacote.pausado { opacity:0.6; border-color:rgba(255,255,255,0.12); background:rgba(255,255,255,0.02); }
    #painelPortalParceiros .pp-pacote-topo { display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:12px; font-weight:800; color:#34D399; }
    #painelPortalParceiros .pp-remover { background:none; border:1px solid rgba(248,113,113,0.4); color:#F87171; border-radius:8px; padding:4px 8px; font-size:11px; font-weight:800; cursor:pointer; }
    #painelPortalParceiros .pp-add { width:100%; min-height:120px; border:2px dashed rgba(16,185,129,0.4); background:transparent; color:#34D399; border-radius:14px; font-weight:800; font-size:13px; cursor:pointer; }
    #painelPortalParceiros .pp-status { font-size:12px; font-weight:700; margin-top:8px; min-height:16px; }
    #painelPortalParceiros .pp-dica { font-size:11px; color:#64748B; margin-top:4px; }
    @media (max-width: 760px) { #painelPortalParceiros .pp-grade { grid-template-columns:1fr; } }
  `;
  document.head.appendChild(css);
}

function urlPortal() {
  return new URL('./anuncie.html', window.location.href).href;
}

function montarPainel() {
  const aba = $('tabPatrocinadores');
  if (!aba || $('painelPortalParceiros')) return false;

  const painel = document.createElement('div');
  painel.id = 'painelPortalParceiros';
  painel.className = 'card-panel';
  painel.innerHTML = `
    <div class="pp-topo">
      <div>
        <h3 class="panel-primary-title">🤝 Portal do Parceiro</h3>
        <p class="panel-subtitle">Controle a página onde as empresas assinam o banner: contato, textos e pacotes.</p>
      </div>
      <div class="pp-link">
        <a id="ppAbrirPortal" href="#" target="_blank" rel="noopener">Abrir página ↗</a>
        <button type="button" class="btn-action secondary" id="ppCopiarLink" style="padding:6px 10px; font-size:12px;">📋 Copiar link para empresas</button>
      </div>
    </div>

    <div class="pp-grade">
      <div class="pp-bloco">
        <h4>📲 Contato comercial</h4>
        <div class="form-group">
          <label>WhatsApp comercial da HUBy (com DDD)</label>
          <input type="tel" id="ppWhatsapp" inputmode="numeric" maxlength="16" placeholder="Ex: 89999999999">
          <div class="pp-dica">É para esse número que o botão "Quero ser parceiro" do app manda a empresa.</div>
        </div>
        <div class="form-group">
          <label>Mensagem que já vem escrita</label>
          <input type="text" id="ppMensagem" maxlength="200">
        </div>
        <div class="form-group">
          <label>E-mail de contato (rodapé da página)</label>
          <input type="email" id="ppEmail" maxlength="120" placeholder="hubymovi@gmail.com">
        </div>
      </div>

      <div class="pp-bloco">
        <h4>📝 Textos e funcionamento</h4>
        <div class="form-group">
          <label>Título principal da página</label>
          <input type="text" id="ppTitulo" maxlength="90">
        </div>
        <div class="form-group">
          <label>Texto de apresentação</label>
          <textarea id="ppTexto" rows="3" maxlength="260"></textarea>
        </div>
        <label class="pp-chave"><span>🟢 Portal aberto para novos parceiros</span><input type="checkbox" id="ppAberto"></label>
        <label class="pp-chave"><span>⚡ Aceitar Pix (1 mês avulso)</span><input type="checkbox" id="ppPix"></label>
      </div>
    </div>

    <div class="pp-bloco" style="margin-top:14px;">
      <h4>📦 Pacotes (até ${MAX_PACOTES})</h4>
      <div class="pp-pacotes" id="ppListaPacotes"></div>
    </div>

    <button type="button" class="btn-action btn-full-center" id="ppSalvar" style="margin-top:14px;">💾 Salvar Portal do Parceiro</button>
    <div class="pp-status" id="ppStatus"></div>
  `;

  aba.prepend(painel);
  $('ppAbrirPortal').href = urlPortal();
  return true;
}

function status(texto, tipo = 'ok') {
  const el = $('ppStatus');
  el.textContent = texto;
  el.style.color = tipo === 'erro' ? '#F87171' : tipo === 'info' ? '#94A3B8' : '#34D399';
}

function novoPacote() {
  return {
    id: `plano_${Date.now().toString(36)}`,
    nome: 'Novo pacote',
    descricao: '',
    valor: 100,
    popup: false,
    prioridade: 5,
    fita: '',
    ativo: true,
    beneficios: ['Banner na vitrine de parceiros', 'Botão direto para o seu WhatsApp']
  };
}

function campo(rotulo, conteudo) {
  const grupo = document.createElement('div');
  grupo.className = 'form-group';
  const label = document.createElement('label');
  label.textContent = rotulo;
  grupo.append(label, conteudo);
  return grupo;
}

function entrada(tipo, valor, aoMudar, extra = {}) {
  const el = document.createElement(tipo === 'textarea' ? 'textarea' : 'input');
  if (tipo !== 'textarea') el.type = tipo;
  Object.assign(el, extra);
  el.value = valor ?? '';
  el.addEventListener('input', () => aoMudar(el.value));
  return el;
}

function chave(texto, marcado, aoMudar) {
  const label = document.createElement('label');
  label.className = 'pp-chave';
  const span = document.createElement('span');
  span.textContent = texto;
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = Boolean(marcado);
  input.addEventListener('change', () => aoMudar(input.checked));
  label.append(span, input);
  return label;
}

function desenharPacotes() {
  const lista = $('ppListaPacotes');
  lista.innerHTML = '';

  pacotes.forEach((p, i) => {
    const card = document.createElement('div');
    card.className = `pp-pacote${p.ativo ? '' : ' pausado'}`;

    const topo = document.createElement('div');
    topo.className = 'pp-pacote-topo';
    const titulo = document.createElement('span');
    titulo.textContent = `Pacote ${i + 1}${p.ativo ? '' : ' • pausado'}`;
    const remover = document.createElement('button');
    remover.type = 'button';
    remover.className = 'pp-remover';
    remover.textContent = 'Remover';
    remover.addEventListener('click', () => {
      if (pacotes.length <= 1) {
        status('Precisa ter pelo menos 1 pacote.', 'erro');
        return;
      }
      if (!confirm(`Remover o pacote "${p.nome}"? Banners já pagos continuam no ar.`)) return;
      pacotes.splice(i, 1);
      desenharPacotes();
      status('Pacote removido. Clique em Salvar para confirmar.', 'info');
    });
    topo.append(titulo, remover);
    card.appendChild(topo);

    card.appendChild(campo('Nome do pacote', entrada('text', p.nome, (v) => { p.nome = v; }, { maxLength: 40 })));

    const linha = document.createElement('div');
    linha.className = 'flex-row-gap';
    const cValor = campo('Valor por mês (R$)', entrada('number', p.valor, (v) => { p.valor = Number(v); }, { min: 1, max: 10000, step: '0.01' }));
    cValor.classList.add('flex-1');
    const selPrioridade = document.createElement('select');
    [['10', '🔥 Máxima'], ['8', '⭐ Muito alta'], ['5', '⭐ Alta'], ['1', '📌 Normal']].forEach(([v, t]) => {
      const op = document.createElement('option');
      op.value = v;
      op.textContent = t;
      selPrioridade.appendChild(op);
    });
    selPrioridade.value = ['10', '8', '5', '1'].includes(String(p.prioridade)) ? String(p.prioridade) : '5';
    selPrioridade.addEventListener('change', () => { p.prioridade = Number(selPrioridade.value); });
    const cPrioridade = campo('Ordem no app', selPrioridade);
    cPrioridade.classList.add('flex-1');
    linha.append(cValor, cPrioridade);
    card.appendChild(linha);

    card.appendChild(campo('Descrição curta', entrada('text', p.descricao, (v) => { p.descricao = v; }, { maxLength: 140 })));
    card.appendChild(campo('Selo de destaque (opcional)', entrada('text', p.fita, (v) => { p.fita = v; }, { maxLength: 30, placeholder: 'Ex: 🔥 Mais escolhido' })));
    card.appendChild(campo('Benefícios (um por linha)', entrada('textarea', (p.beneficios || []).join('\n'), (v) => {
      p.beneficios = v.split('\n');
    }, { rows: 4 })));

    card.appendChild(chave('🚀 Aparece no pop-up ao abrir o app', p.popup, (v) => { p.popup = v; }));
    card.appendChild(chave('✅ Pacote à venda', p.ativo, (v) => {
      p.ativo = v;
      card.classList.toggle('pausado', !v);
      titulo.textContent = `Pacote ${i + 1}${v ? '' : ' • pausado'}`;
    }));

    lista.appendChild(card);
  });

  if (pacotes.length < MAX_PACOTES) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'pp-add';
    add.textContent = '+ Adicionar pacote';
    add.addEventListener('click', () => {
      pacotes.push(novoPacote());
      desenharPacotes();
    });
    lista.appendChild(add);
  }
}

function preencher(cfg) {
  $('ppWhatsapp').value = cfg.whatsapp || '';
  $('ppMensagem').value = cfg.mensagem_whatsapp || '';
  $('ppEmail').value = cfg.email_contato || '';
  $('ppTitulo').value = cfg.hero_titulo || '';
  $('ppTexto').value = cfg.hero_texto || '';
  $('ppAberto').checked = cfg.portal_aberto !== false;
  $('ppPix').checked = cfg.aceitar_pix !== false;
  pacotes = (cfg.planos || []).map((p) => ({ ...p, beneficios: [...(p.beneficios || [])] }));
  desenharPacotes();
}

async function carregar() {
  status('Carregando...', 'info');
  try {
    const resp = await fetch(`${API_URL}/api/parceiros/admin/config`, {
      headers: { Authorization: `Bearer ${token()}` }
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(dados.erro || 'Não foi possível carregar.');
    preencher(dados);
    status(dados.whatsapp ? '' : '⚠️ Cadastre o WhatsApp comercial para o botão do app funcionar.', dados.whatsapp ? 'ok' : 'erro');
  } catch (err) {
    status(err.message, 'erro');
  }
}

async function salvar() {
  const btn = $('ppSalvar');
  const zap = $('ppWhatsapp').value.replace(/\D/g, '');
  if (zap && (zap.length < 10 || zap.length > 13)) {
    status('WhatsApp inválido. Use DDD + número (ex.: 89999999999).', 'erro');
    return;
  }

  const corpo = {
    whatsapp: zap,
    mensagem_whatsapp: $('ppMensagem').value.trim(),
    email_contato: $('ppEmail').value.trim(),
    hero_titulo: $('ppTitulo').value.trim(),
    hero_texto: $('ppTexto').value.trim(),
    portal_aberto: $('ppAberto').checked,
    aceitar_pix: $('ppPix').checked,
    planos: pacotes.map((p) => ({
      ...p,
      valor: Number(p.valor),
      beneficios: (p.beneficios || []).map((b) => b.trim()).filter(Boolean)
    }))
  };

  btn.disabled = true;
  status('Salvando...', 'info');
  try {
    const resp = await fetch(`${API_URL}/api/parceiros/admin/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
      body: JSON.stringify(corpo)
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(dados.erro || 'Não foi possível salvar.');
    preencher(dados.config);
    status('✅ Portal do Parceiro salvo! A página já mostra as mudanças.');
  } catch (err) {
    status(err.message, 'erro');
  } finally {
    btn.disabled = false;
  }
}

function iniciar() {
  const role = (localStorage.getItem('huby_user_role') || '').toLowerCase();
  if (!token() || (role !== 'admin' && role !== 'administrador')) return;

  injetarEstilos();
  if (!montarPainel()) return;

  $('ppSalvar').addEventListener('click', salvar);
  $('ppCopiarLink').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(urlPortal());
      status('📋 Link copiado! Cole na conversa com a empresa.');
    } catch (e) {
      prompt('Copie o link:', urlPortal());
    }
  });

  carregar();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', iniciar);
} else {
  iniciar();
}