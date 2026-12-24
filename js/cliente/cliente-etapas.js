// js/cliente/cliente-etapas.js - Tela do passageiro por etapas
// Destino → Parada → Categoria → Pagamento → Confirmar → Corrida
// Este módulo só mostra/esconde as etapas e monta o resumo. Quem calcula preço, busca endereço,
// aplica cupom e envia o pedido continua sendo o código de sempre (app-cliente.js e cliente-pedidos.js).
// Segurança: todo texto do usuário (endereços, recebedor) entra na tela como texto puro.
import { estadoCliente } from './cliente-estado.js';
import { estadoRecursos } from './cliente-recursos.js';
import { precoCategoria, extrairDistanciaKm } from './cliente-pedidos.js';
import { notificar } from '../util/alertas-huby.js';

const ETAPAS_DO_PEDIDO = ['parada', 'categoria', 'pagamento', 'confirmar'];
const CHAVE_RECENTES = 'huby_destinos_recentes';
const CHAVE_PAGAMENTO = 'huby_pagamento_preferido';
const PAGAMENTOS = {
  pix: 'Pix',
  dinheiro: 'Dinheiro',
  cartao: 'Cartão na maquininha'
};
const NOMES_CATEGORIA = { carro: 'HUBy Carro', moto: 'HUBy Moto', entrega: 'HUBy Flash' };

let etapaAtual = 'inicio';
let ultimaChaveDestino = '';

const $ = (id) => document.getElementById(id);

function formatarReais(valor) {
  return `R$ ${Number(valor || 0).toFixed(2).replace('.', ',')}`;
}

function chaveDestinoAtual() {
  const c = estadoCliente.coordsDestino;
  if (!Array.isArray(c) || c.length < 2) return '';
  return `${Number(c[0]).toFixed(5)},${Number(c[1]).toFixed(5)}`;
}

function nomeDestinoAtual() {
  const txt = String($('inputPesquisaLocal')?.value || '').trim();
  return txt || 'Destino escolhido';
}

function nomeOrigemAtual() {
  const txt = String(estadoCliente.enderecoOrigem || $('inputOrigemLocal')?.value || '').trim();
  return txt || 'Minha localização atual';
}

function duracaoMinAtual() {
  const total = Number(estadoCliente.duracaoTotalComParadas);
  if (Number.isFinite(total) && total > 0) return Math.round(total);
  const r = estadoCliente.rotaAtual;
  const d = Number(r?.duracaoMin ?? r?.duracao_min ?? (r?.duration ? r.duration / 60 : 0));
  return Number.isFinite(d) && d > 0 ? Math.round(d) : 0;
}

function textoDistDur() {
  const km = extrairDistanciaKm();
  const min = duracaoMinAtual();
  const kmTxt = km > 0 ? `${km.toFixed(1).replace('.', ',')} km` : '';
  const minTxt = min > 0 ? `${min} min` : '';
  return [kmTxt, minTxt].filter(Boolean).join(' · ');
}

// ============================================================================
// TROCA DE ETAPA
// ============================================================================
export function irParaEtapa(nova) {
  etapaAtual = nova;
  const dock = $('dockCliente');
  if (dock) dock.dataset.etapa = nova;

  document.querySelectorAll('#dockCliente [data-etapas]').forEach((bloco) => {
    const lista = String(bloco.getAttribute('data-etapas') || '').split(/\s+/);
    const visivel = lista.includes(nova);
    const estava = !bloco.hidden;
    bloco.hidden = !visivel;
    // Reinicia a animação de entrada quando a etapa aparece
    if (visivel && !estava && bloco.classList.contains('hc-etapa')) {
      bloco.style.animation = 'none';
      void bloco.offsetWidth;
      bloco.style.animation = '';
    }
  });

  // Barra de progresso (só nas etapas do pedido)
  const idx = ETAPAS_DO_PEDIDO.indexOf(nova);
  const progresso = $('hcProgresso');
  if (progresso) progresso.hidden = idx < 0;
  document.querySelectorAll('#hcBarras span').forEach((s, i) => s.classList.toggle('on', i <= idx));
  const passo = $('hcPasso');
  if (passo) passo.textContent = idx >= 0 ? `${idx + 1}/${ETAPAS_DO_PEDIDO.length}` : '';

  if (nova === 'inicio') desenharAtalhos();
  if (nova === 'categoria') atualizarMetaCategoria();
  if (nova === 'pagamento') desenharPagamento();
  if (nova === 'confirmar') desenharResumo();

  if (dock) dock.scrollTop = 0;
  try { estadoCliente.hubyMapa?.invalidarTamanho?.(); } catch (e) {}
}

function voltarEtapa() {
  const anterior = { parada: 'inicio', categoria: 'parada', pagamento: 'categoria', confirmar: 'pagamento' }[etapaAtual];
  if (!anterior) return;
  if (anterior === 'inicio') {
    // Voltar ao início = escolher outro destino (limpa o destino atual com o botão de sempre)
    ultimaChaveDestino = '';
    $('btnLimparPesquisa')?.click();
    $('inputPesquisaLocal')?.blur();
  }
  irParaEtapa(anterior);
}

// ============================================================================
// ETAPA 1: ATALHOS (CASA, TRABALHO E DESTINOS RECENTES)
// ============================================================================
function lerRecentes() {
  try {
    const lista = JSON.parse(localStorage.getItem(CHAVE_RECENTES) || '[]');
    return Array.isArray(lista) ? lista.filter((r) => r && r.nome && Number.isFinite(Number(r.lat)) && Number.isFinite(Number(r.lng))) : [];
  } catch (e) {
    return [];
  }
}

function salvarRecente() {
  const c = estadoCliente.coordsDestino;
  const nome = nomeDestinoAtual();
  if (!Array.isArray(c) || /^Destino \(/.test(nome)) return; // toque solto no mapa não vira atalho
  const novo = { nome: nome.slice(0, 80), lat: Number(c[0]), lng: Number(c[1]) };
  const lista = lerRecentes().filter((r) => r.nome.toLowerCase() !== novo.nome.toLowerCase());
  lista.unshift(novo);
  try { localStorage.setItem(CHAVE_RECENTES, JSON.stringify(lista.slice(0, 4))); } catch (e) {}
}

function criarAtalho(icone, titulo, subtitulo, aoTocar, atraso) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hc-atalho hc-tap hc-stg';
  btn.style.animationDelay = `${atraso}s`;
  const ic = document.createElement('span');
  ic.className = 'ic';
  ic.textContent = icone;
  const tx = document.createElement('span');
  const b = document.createElement('b');
  b.textContent = titulo;
  const s = document.createElement('small');
  s.textContent = subtitulo;
  tx.append(b, s);
  btn.append(ic, tx);
  btn.addEventListener('click', aoTocar);
  return btn;
}

function desenharAtalhos() {
  const area = $('hcAtalhos');
  if (!area) return;
  area.textContent = '';
  let atraso = 0.1;

  const casa = String($('txtMenuCasaDesc')?.textContent || '');
  const trabalho = String($('txtMenuTrabalhoDesc')?.textContent || '');
  const definido = (t) => t && !/Toque no lápis/i.test(t);

  if (definido(casa)) {
    area.append(criarAtalho('🏠', 'Casa', casa.slice(0, 40), () => $('actionIrCasa')?.click(), atraso));
    atraso += 0.07;
  }
  if (definido(trabalho)) {
    area.append(criarAtalho('🏢', 'Trabalho', trabalho.slice(0, 40), () => $('actionIrTrabalho')?.click(), atraso));
    atraso += 0.07;
  }

  lerRecentes().slice(0, 3).forEach((r) => {
    area.append(criarAtalho('🕘', r.nome, 'Recente', () => {
      // Usa o mesmo caminho da busca por voz: traça a rota e calcula o preço
      window.dispatchEvent(new CustomEvent('huby_local_selecionado_ia', { detail: { nome: r.nome, coords: [r.lat, r.lng] } }));
    }, atraso));
    atraso += 0.07;
  });

  area.hidden = area.children.length === 0;
}

// ============================================================================
// ETAPA 2: PARADA NO CAMINHO
// ============================================================================
function marcarOpcaoParada() {
  const temParada = (estadoCliente.paradasIntermediarias || []).length > 0;
  $('hcSemParada')?.setAttribute('aria-pressed', temParada ? 'false' : 'true');
  $('btnAddParada')?.setAttribute('aria-pressed', temParada ? 'true' : 'false');
}

function escolherSemParada() {
  // Remove as paradas pelo botão de cada uma (assim o preço é recalculado do jeito de sempre)
  document.querySelectorAll('#containerParadasIntermediarias .stop-remove-btn').forEach((b) => b.click());
  marcarOpcaoParada();
}

// ============================================================================
// ETAPA 3: CATEGORIA (+ DADOS DO HUBY FLASH)
// ============================================================================
function atualizarMetaCategoria() {
  const meta = $('hcMetaRota');
  if (meta) meta.textContent = textoDistDur();
}

function continuarCategoria() {
  if (estadoCliente.categoriaSelecionada === 'entrega') {
    const recebedor = String($('inputRecebedor')?.value || '').trim();
    const tipo = String($('selectTipoItem')?.value || '');
    if (recebedor.length < 3) {
      notificar('Informe o nome e o telefone de quem vai receber a encomenda.', 'alerta');
      $('inputRecebedor')?.focus();
      return;
    }
    if (!tipo) {
      notificar('Escolha o que você vai enviar.', 'alerta');
      $('selectTipoItem')?.focus();
      return;
    }
  }
  irParaEtapa('pagamento');
}

// ============================================================================
// ETAPA 4: PAGAMENTO
// ============================================================================
function lerPagamentoPreferido() {
  try {
    const v = localStorage.getItem(CHAVE_PAGAMENTO);
    return PAGAMENTOS[v] ? v : 'pix';
  } catch (e) {
    return 'pix';
  }
}

function escolherPagamento(forma) {
  if (!PAGAMENTOS[forma]) return;
  estadoRecursos.formaPagamento = forma;
  try { localStorage.setItem(CHAVE_PAGAMENTO, forma); } catch (e) {}
  desenharPagamento();
}

function desenharPagamento() {
  if (!PAGAMENTOS[estadoRecursos.formaPagamento]) estadoRecursos.formaPagamento = lerPagamentoPreferido();
  document.querySelectorAll('#dockCliente [data-pagamento]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.getAttribute('data-pagamento') === estadoRecursos.formaPagamento ? 'true' : 'false');
  });
}

// ============================================================================
// ETAPA 5: RESUMO "TUDO CERTO?"
// ============================================================================
function linhaPonto(classe, texto, extra = '') {
  const lin = document.createElement('div');
  lin.className = 'lin';
  const p = document.createElement('span');
  p.className = classe;
  const t = document.createElement('span');
  t.textContent = texto;
  if (extra) t.style.cssText = extra;
  lin.append(p, t);
  return lin;
}

function linhaValor(rotulo, valor, verde = false) {
  const lin = document.createElement('div');
  lin.className = 'val';
  const a = document.createElement('span');
  a.textContent = rotulo;
  const b = document.createElement('span');
  b.textContent = valor;
  if (verde) b.className = 'verde';
  lin.append(a, b);
  return lin;
}

export function desenharResumo() {
  const caixa = $('hcResumo');
  if (!caixa) return;
  caixa.textContent = '';

  caixa.append(linhaPonto('p1', nomeOrigemAtual()));
  (estadoCliente.paradasIntermediarias || []).forEach((p) => {
    if (p && !p.nota) caixa.append(linhaPonto('p2', `Parada: ${String(p.endereco || '').slice(0, 60)}`, 'color:#C9D3E0'));
  });
  caixa.append(linhaPonto('p3', nomeDestinoAtual(), 'font-weight:500'));

  const hr = document.createElement('hr');
  caixa.append(hr);

  const categoria = estadoCliente.categoriaSelecionada || 'carro';
  const preco = precoCategoria(categoria);
  const nomeCat = NOMES_CATEGORIA[categoria] || 'HUBy';
  const dist = textoDistDur();

  if (preco && preco.desconto > 0 && preco.valorSemDesconto > preco.valor) {
    caixa.append(linhaValor(nomeCat + (dist ? ` · ${dist}` : ''), formatarReais(preco.valorSemDesconto)));
    caixa.append(linhaValor(`Cupom ${estadoRecursos.cupomAplicado || ''}`.trim(), `− ${formatarReais(preco.desconto)}`, true));
  } else {
    caixa.append(linhaValor(nomeCat + (dist ? ` · ${dist}` : ''), preco ? formatarReais(preco.valor) : '--'));
  }

  const qtdParadas = (estadoCliente.paradasIntermediarias || []).filter((p) => p && !p.nota).length;
  if (qtdParadas > 0) caixa.append(linhaValor(qtdParadas === 1 ? '1 parada (já no total)' : `${qtdParadas} paradas (já no total)`, 'incluído'));

  if (categoria === 'entrega') {
    const recebedor = String($('inputRecebedor')?.value || '').trim();
    const sel = $('selectTipoItem');
    const tipo = sel && sel.value ? sel.options[sel.selectedIndex].text : '';
    if (recebedor) caixa.append(linhaValor('Quem recebe', recebedor.slice(0, 40)));
    if (tipo) caixa.append(linhaValor('Encomenda', tipo.replace(/^\S+\s/, '').slice(0, 40)));
  }

  const tot = document.createElement('div');
  tot.className = 'tot';
  const b = document.createElement('b');
  b.textContent = `Total · ${PAGAMENTOS[estadoRecursos.formaPagamento] || 'Pix'}`;
  const forte = document.createElement('strong');
  forte.textContent = preco ? formatarReais(preco.valor) : '--';
  tot.append(b, forte);
  caixa.append(tot);

  if (preco && !preco.oficial) {
    const aviso = document.createElement('div');
    aviso.style.cssText = 'font-size:12px;color:#93A1B5;margin-top:6px;';
    aviso.textContent = 'Valor estimado. O preço final é confirmado ao chamar.';
    caixa.append(aviso);
  }
}

// ============================================================================
// LIGAÇÕES COM O RESTO DO APP
// ============================================================================
function aoMudarResumo() {
  const chave = chaveDestinoAtual();
  if (etapaAtual === 'corrida') return;

  if (chave && chave !== ultimaChaveDestino && etapaAtual === 'inicio') {
    ultimaChaveDestino = chave;
    salvarRecente();
    marcarOpcaoParada();
    irParaEtapa('parada');
    return;
  }

  if (!chave && ETAPAS_DO_PEDIDO.includes(etapaAtual)) {
    ultimaChaveDestino = '';
    irParaEtapa('inicio');
    return;
  }

  ultimaChaveDestino = chave || ultimaChaveDestino;
  if (etapaAtual === 'parada') marcarOpcaoParada();
  if (etapaAtual === 'categoria') atualizarMetaCategoria();
  if (etapaAtual === 'confirmar') desenharResumo();
}

export function configurarEtapasCliente() {
  if (!$('dockCliente')) return;

  estadoRecursos.formaPagamento = lerPagamentoPreferido();

  $('hcVoltar')?.addEventListener('click', voltarEtapa);
  $('hcSemParada')?.addEventListener('click', escolherSemParada);
  $('hcContinuarParada')?.addEventListener('click', () => irParaEtapa('categoria'));
  $('hcContinuarCategoria')?.addEventListener('click', continuarCategoria);
  $('hcContinuarPagamento')?.addEventListener('click', () => irParaEtapa('confirmar'));
  document.querySelectorAll('#dockCliente [data-pagamento]').forEach((btn) => {
    btn.addEventListener('click', () => escolherPagamento(btn.getAttribute('data-pagamento')));
  });

  // O resumo de valores mudou (destino novo, parada, cupom, categoria...)
  window.addEventListener('huby_resumo_atualizado', aoMudarResumo);
  window.addEventListener('huby_precos_atualizados', () => {
    if (etapaAtual === 'confirmar') desenharResumo();
  });

  // Corrida criada / painel limpo / agendamento registrado
  window.addEventListener('huby_corrida_iniciada', () => irParaEtapa('corrida'));
  window.addEventListener('huby_painel_resetado', () => {
    ultimaChaveDestino = '';
    irParaEtapa('inicio');
  });
  window.addEventListener('huby_agendamento_criado', () => {
    ultimaChaveDestino = '';
    $('btnLimparPesquisa')?.click();
    $('inputPesquisaLocal')?.blur();
    irParaEtapa('inicio');
  });

  // Ao abrir o app com uma corrida em andamento, começa direto na tela da corrida
  const temCorrida = Boolean(localStorage.getItem('huby_pedido_ativo_id'));
  irParaEtapa(temCorrida ? 'corrida' : 'inicio');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', configurarEtapasCliente);
} else {
  configurarEtapasCliente();
}