// ============================================================================
// PAINEL ADMIN • RELATÓRIO FINANCEIRO MENSAL (para a contabilidade)
// Aparece no fim da aba "Desempenho & Caixa".
// Mostra o resumo do mês e baixa as planilhas (CSV, abre no Excel).
// ============================================================================
import { API_URL } from './config.js';

const $ = (id) => document.getElementById(id);
const token = () => localStorage.getItem('huby_token') || '';
const reais = (v) => (Number(v) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function mesAtual() {
  const agora = new Date();
  return `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, '0')}`;
}

function injetarEstilos() {
  if ($('estiloRelatorioFinanceiro')) return;
  const css = document.createElement('style');
  css.id = 'estiloRelatorioFinanceiro';
  css.textContent = `
    #painelRelatorioFinanceiro { margin-top: 18px; }
    #painelRelatorioFinanceiro .rf-barra { display:flex; gap:10px; align-items:flex-end; flex-wrap:wrap; margin-bottom:14px; }
    #painelRelatorioFinanceiro .rf-barra input { background:#0C1220; color:#F1F5F9; border:1px solid rgba(255,255,255,0.14); border-radius:10px; padding:9px 12px; font-size:14px; }
    #painelRelatorioFinanceiro .rf-cards { display:grid; grid-template-columns:repeat(auto-fill, minmax(190px, 1fr)); gap:10px; margin-bottom:14px; }
    #painelRelatorioFinanceiro .rf-card { background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:12px; padding:12px; }
    #painelRelatorioFinanceiro .rf-card small { display:block; font-size:11px; color:#94A3B8; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:4px; }
    #painelRelatorioFinanceiro .rf-card b { font-size:19px; color:#F1F5F9; }
    #painelRelatorioFinanceiro .rf-card span { display:block; font-size:11.5px; color:#64748B; margin-top:3px; }
    #painelRelatorioFinanceiro .rf-card.destaque { border-color:rgba(16,185,129,0.45); background:rgba(16,185,129,0.08); }
    #painelRelatorioFinanceiro .rf-card.destaque b { color:#34D399; }
    #painelRelatorioFinanceiro .rf-acoes { display:flex; gap:10px; flex-wrap:wrap; }
    #painelRelatorioFinanceiro .rf-status { font-size:12px; margin-top:10px; min-height:16px; color:#94A3B8; }
    #painelRelatorioFinanceiro .rf-aviso { font-size:12px; color:#FBBF24; margin-top:8px; }
  `;
  document.head.appendChild(css);
}

function montarPainel() {
  const aba = $('tabMetricas');
  if (!aba || $('painelRelatorioFinanceiro')) return false;

  const painel = document.createElement('div');
  painel.id = 'painelRelatorioFinanceiro';
  painel.className = 'card-panel';
  painel.innerHTML = `
    <h3 class="panel-primary-title">📑 Relatório mensal para a contabilidade</h3>
    <p class="panel-subtitle">Corridas (valor total, comissão da HUBy e repasse ao motorista) e receitas de publicidade do mês, no horário de Brasília.</p>

    <div class="rf-barra">
      <div class="form-group" style="margin:0;">
        <label>Mês</label>
        <input type="month" id="rfMes">
      </div>
      <button type="button" class="btn-action" id="rfVer">📊 Ver resumo</button>
    </div>

    <div class="rf-cards" id="rfCards"></div>
    <div class="rf-aviso" id="rfAviso" hidden></div>

    <div class="rf-acoes">
      <button type="button" class="btn-action secondary" id="rfBaixarCorridas">⬇️ Planilha de corridas</button>
      <button type="button" class="btn-action secondary" id="rfBaixarPublicidade">⬇️ Planilha de publicidade</button>
    </div>
    <div class="rf-status" id="rfStatus"></div>
  `;
  aba.appendChild(painel);
  $('rfMes').value = mesAtual();
  return true;
}

function status(texto, erro = false) {
  const el = $('rfStatus');
  el.textContent = texto;
  el.style.color = erro ? '#F87171' : '#94A3B8';
}

function card(titulo, valor, detalhe = '', destaque = false) {
  const div = document.createElement('div');
  div.className = `rf-card${destaque ? ' destaque' : ''}`;
  const small = document.createElement('small');
  small.textContent = titulo;
  const b = document.createElement('b');
  b.textContent = valor;
  div.append(small, b);
  if (detalhe) {
    const span = document.createElement('span');
    span.textContent = detalhe;
    div.appendChild(span);
  }
  return div;
}

async function verResumo() {
  const mes = $('rfMes').value;
  if (!mes) return status('Escolha o mês.', true);
  status('Carregando...');
  try {
    const resp = await fetch(`${API_URL}/api/admin/relatorio-financeiro?mes=${encodeURIComponent(mes)}`, {
      headers: { Authorization: `Bearer ${token()}` }
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(dados.erro || 'Não foi possível carregar o relatório.');

    const r = dados.resumo;
    const c = r.corridas;
    const cards = $('rfCards');
    cards.innerHTML = '';
    cards.append(
      card('Receita da HUBy no mês', reais(r.receita_huby_total), 'Comissões + publicidade', true),
      card('Comissões das corridas', reais(c.comissao_huby), `${c.quantidade} corridas concluídas`),
      card('Publicidade (banners)', reais(r.publicidade.valor_total), `${r.publicidade.quantidade} pagamentos`),
      card('Valor total das corridas', reais(c.valor_total_corridas), `Repasse aos motoristas: ${reais(c.repasse_motoristas)}`),
      card('Recebido na conta HUBy', reais(c.recebidas_na_conta_huby.valor), `${c.recebidas_na_conta_huby.quantidade} corridas por Pix · repasse ${reais(c.recebidas_na_conta_huby.repasse)}`),
      card('Pago direto ao motorista', reais(c.pagas_direto_ao_motorista.valor), `Comissão a receber: ${reais(c.pagas_direto_ao_motorista.comissao_a_receber)}`)
    );

    const aviso = $('rfAviso');
    if (c.com_comissao_estimada > 0) {
      aviso.hidden = false;
      aviso.textContent = `⚠️ ${c.com_comissao_estimada} corrida(s) sem registro de comissão na carteira: a comissão foi estimada pela taxa padrão.`;
    } else {
      aviso.hidden = true;
    }
    status(`Resumo de ${mes.split('-').reverse().join('/')} carregado.`);
  } catch (err) {
    status(err.message, true);
  }
}

async function baixar(tipo) {
  const mes = $('rfMes').value;
  if (!mes) return status('Escolha o mês.', true);
  status('Gerando planilha...');
  try {
    const resp = await fetch(`${API_URL}/api/admin/relatorio-financeiro?mes=${encodeURIComponent(mes)}&formato=csv&tipo=${tipo}`, {
      headers: { Authorization: `Bearer ${token()}` }
    });
    if (!resp.ok) {
      const dados = await resp.json().catch(() => ({}));
      throw new Error(dados.erro || 'Não foi possível gerar a planilha.');
    }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `huby-${tipo}-${mes}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    status('✅ Planilha baixada. Abra no Excel ou mande para o contador.');
  } catch (err) {
    status(err.message, true);
  }
}

function iniciar() {
  const role = (localStorage.getItem('huby_user_role') || '').toLowerCase();
  if (!token() || (role !== 'admin' && role !== 'administrador')) return;
  injetarEstilos();
  if (!montarPainel()) return;
  $('rfVer').addEventListener('click', verResumo);
  $('rfBaixarCorridas').addEventListener('click', () => baixar('corridas'));
  $('rfBaixarPublicidade').addEventListener('click', () => baixar('publicidade'));
  verResumo();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', iniciar);
} else {
  iniciar();
}