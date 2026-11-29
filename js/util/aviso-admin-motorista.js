// js/util/aviso-admin-motorista.js - Avisa quando o ADMIN abre o app do motorista
// (a conta de admin não é motorista: não fica online, não tem perfil nem carteira de motorista)
(function () {
  let role = '';
  try {
    role = String(localStorage.getItem('huby_user_role') || '').toLowerCase();
  } catch (e) {
    return;
  }
  if (role !== 'admin' && role !== 'administrador') return;

  function criar(tag, estilo, texto) {
    const el = document.createElement(tag);
    if (estilo) el.style.cssText = estilo;
    if (texto !== undefined) el.textContent = texto;
    return el;
  }

  function sairEEntrarComoMotorista() {
    try {
      ['huby_token', 'huby_user_role', 'huby_user_name', 'huby_user_id',
        'huby_motorista_id', 'huby_status_aprovacao', 'huby_motorista_online'
      ].forEach((k) => localStorage.removeItem(k));
      localStorage.setItem('huby_tipo_acesso', 'motorista');
    } catch (e) {}
    window.location.replace('./login.html?perfil=motorista');
  }

  function mostrarAviso() {
    if (document.getElementById('avisoAdminNoAppMotorista')) return;

    const fundo = criar('div', 'position:fixed;inset:0;z-index:100090;background:rgba(6,10,18,0.9);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;');
    fundo.id = 'avisoAdminNoAppMotorista';

    const caixa = criar('div', 'background:#111827;border:1.5px solid rgba(56,189,248,0.4);border-radius:18px;width:100%;max-width:380px;padding:22px;color:#E5E7EB;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.8);');
    caixa.appendChild(criar('div', 'font-size:40px;margin-bottom:6px;', '🛡️'));
    caixa.appendChild(criar('h3', 'margin:0 0 8px;font-size:17px;font-weight:900;color:#FFF;', 'Você está com a conta de administrador'));
    caixa.appendChild(criar('p', 'margin:0 0 16px;font-size:13px;line-height:1.5;color:#94A3B8;', 'Para dirigir e receber corridas, entre com uma conta de motorista parceiro.'));

    const estiloBtn = 'display:block;width:100%;border:none;border-radius:12px;padding:12px;font-size:14px;font-weight:900;cursor:pointer;margin-top:8px;';

    const btnPainel = criar('button', estiloBtn + 'background:#38BDF8;color:#04121F;', '📊 Ir para o painel admin');
    btnPainel.type = 'button';
    btnPainel.addEventListener('click', () => window.location.replace('./admin.html'));

    const btnMotorista = criar('button', estiloBtn + 'background:#10B981;color:#02261C;', '🚘 Entrar como motorista');
    btnMotorista.type = 'button';
    btnMotorista.addEventListener('click', sairEEntrarComoMotorista);

    const btnOlhar = criar('button', 'display:block;width:100%;background:none;border:none;color:#94A3B8;font-size:12px;font-weight:700;text-decoration:underline;cursor:pointer;margin-top:12px;padding:6px;', 'Só olhar o app');
    btnOlhar.type = 'button';
    btnOlhar.addEventListener('click', () => fundo.remove());

    caixa.append(btnPainel, btnMotorista, btnOlhar);
    fundo.appendChild(caixa);
    document.body.appendChild(fundo);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mostrarAviso);
  } else {
    mostrarAviso();
  }
})();