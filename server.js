import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { createServer } from 'http';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import * as Sentry from '@sentry/node';
import { MercadoPagoConfig, Payment } from 'mercadopago';
import { sql, JWT_SECRET } from './db.js';
import { salaUsuario, salaMotorista, SALA_MOTORISTAS } from './services/salas-socket.js';

import authRoutes from './routes/auth.routes.js';
import pedidosRouter, { iniciarDespachanteAgendamentos } from './routes/pedidos.routes.js';
import adminRoutes, { lerTarifasDoBanco, extrairObjetoJSONB } from './routes/admin.routes.js';
import carteiraRoutes from './routes/carteira.routes.js';
import dinamicaRoutes from './routes/dinamica.routes.js';
import motoristaRoutes from './routes/motorista.routes.js';
import marketplaceRouter from './routes/marketplace.routes.js';
import pushRoutes from './routes/push.routes.js';
import indicacoesRoutes from './routes/indicacoes.routes.js';
import suporteRouter from './routes/suporte.routes.js';
import mpOauthRoutes, { exigirMercadoPagoParaFicarOnline } from './routes/mp-oauth.routes.js';

dotenv.config();

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'production',
    tracesSampleRate: 0.2
  });
  console.log('🛡️ Monitor de erros Sentry conectado e ativo.');
}

const app = express();
const port = process.env.PORT || 3000;
const server = createServer(app);

const EM_PRODUCAO = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

const origensPermitidas = new Set([
  'https://hubymovi-01.github.io',
  ...(process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean),
  ...(EM_PRODUCAO ? [] : [
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5500',
    'http://localhost:8080'
  ])
]);

const checarOrigem = (origin, callback) => {
  if (!origin || origensPermitidas.has(origin)) return callback(null, true);
  console.warn(`CORS: origem bloqueada: ${origin}`);
  return callback(null, false);
};

const corsOpcoes = {
  origin: checarOrigem,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization'],
  credentials: true
};

const io = new Server(server, { cors: corsOpcoes });
app.set('io', io);

const SOCKET_EXIGE_LOGIN = process.env.SOCKET_EXIGE_LOGIN === 'true';

io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;

  if (token) {
    try {
      socket.data.usuario = jwt.verify(String(token), JWT_SECRET);
    } catch (err) {
      return next(new Error('Sessão inválida.'));
    }
  } else if (SOCKET_EXIGE_LOGIN) {
    return next(new Error('Login necessário.'));
  }

  next();
});

// ============================================================================
// SOCKET: SALAS POR CORRIDA (só passageiro, motorista da corrida e admin recebem o GPS)
// ============================================================================
const SALA_ADMINS = 'admins';
const salaCorrida = (pedidoId) => `corrida:${pedidoId}`;
const STATUS_RASTREAVEIS = [
  'aceito', 'a_caminho', 'chegou_local', 'aguardando_passageiro',
  'no_local', 'motorista_no_local', 'em_andamento', 'em_viagem'
];
const INTERVALO_MIN_GPS_MS = 700;
const cacheCorridas = new Map();
const ultimaPosicaoPorCorrida = new Map();

// Limpa posições antigas a cada 5 minutos
setInterval(() => {
  const limite = Date.now() - 10 * 60 * 1000;
  for (const [id, reg] of ultimaPosicaoPorCorrida) {
    if (reg.em < limite) ultimaPosicaoPorCorrida.delete(id);
  }
}, 5 * 60 * 1000).unref();

function ehAdminSocket(usuario) {
  const role = String(usuario?.role || usuario?.funcao || '').toLowerCase();
  return role === 'admin' || role === 'administrador';
}

// Descobre (uma vez por conexão) qual motorista está neste socket
async function motoristaIdDoSocket(socket) {
  if (socket.data.motoristaId !== undefined) return socket.data.motoristaId;
  const usuario = socket.data.usuario;
  if (!usuario || String(usuario.role || '').toLowerCase() !== 'motorista') {
    socket.data.motoristaId = null;
    return null;
  }
  const ids = [usuario.id, usuario.motoristaId]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(String);
  if (!ids.length) {
    socket.data.motoristaId = null;
    return null;
  }
  try {
    const rows = await sql`
      SELECT id FROM motoristas
      WHERE id::text = ANY(${ids}) OR usuario_id::text = ANY(${ids})
      LIMIT 1;
    `;
    socket.data.motoristaId = rows[0]?.id ? String(rows[0].id) : null;
  } catch (e) {
    return null;
  }
  return socket.data.motoristaId;
}

// Dono e status da corrida (guardado por 15 segundos para não pesar o banco)
async function dadosDaCorrida(pedidoIdBruto) {
  const pedidoId = String(pedidoIdBruto ?? '').trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(pedidoId)) return null;

  const emCache = cacheCorridas.get(pedidoId);
  if (emCache && Date.now() - emCache.em < 15000) return emCache;

  const rows = await sql`
    SELECT id, cliente_id, motorista_id, status
    FROM pedidos
    WHERE id::text = ${pedidoId}
    LIMIT 1;
  `;
  if (!rows.length) {
    cacheCorridas.delete(pedidoId);
    return null;
  }

  const dados = {
    id: String(rows[0].id),
    clienteId: rows[0].cliente_id ? String(rows[0].cliente_id) : null,
    motoristaId: rows[0].motorista_id ? String(rows[0].motorista_id) : null,
    status: String(rows[0].status || '').toLowerCase(),
    em: Date.now()
  };
  cacheCorridas.set(pedidoId, dados);
  if (cacheCorridas.size > 2000) cacheCorridas.clear();
  return dados;
}

// Ao conectar, cada um entra nas suas salas: admins, motoristas, a sua própria
// e a da corrida que estiver em andamento (assim um app reaberto continua recebendo tudo).
const STATUS_CORRIDA_ABERTA = [
  'pendente', 'aguardando', 'buscando', 'criado', 'agendado',
  ...STATUS_RASTREAVEIS
];

async function entrarNasSalasIniciais(socket) {
  const usuario = socket.data.usuario;
  if (!usuario) return; // sem login: só recebe avisos públicos (tarifas, banners)

  if (ehAdminSocket(usuario)) socket.join(SALA_ADMINS);
  if (usuario.id !== undefined && usuario.id !== null) socket.join(salaUsuario(String(usuario.id)));

  try {
    const motoristaId = await motoristaIdDoSocket(socket);
    if (motoristaId) {
      socket.join(SALA_MOTORISTAS);
      socket.join(salaMotorista(motoristaId));
    }

    const corridas = await sql`
      SELECT id FROM pedidos
      WHERE LOWER(status) = ANY(${STATUS_CORRIDA_ABERTA})
        AND (
          cliente_id::text = ${String(usuario.id ?? '')}
          OR (${motoristaId || ''} <> '' AND motorista_id::text = ${motoristaId || ''})
        )
        AND criado_em > NOW() - INTERVAL '2 days'
      ORDER BY criado_em DESC
      LIMIT 3;
    `;
    corridas.forEach((c) => socket.join(salaCorrida(String(c.id))));
  } catch (err) {
    // Se o banco falhar aqui, o app ainda recebe tudo pelo "entrar_corrida" e pelas consultas de status
  }
}

io.on('connection', (socket) => {
  entrarNasSalasIniciais(socket);

  // Passageiro ou motorista pede para acompanhar UMA corrida (o servidor confere se é dele)
  socket.on('entrar_corrida', async (dados, ack) => {
    const responder = typeof ack === 'function' ? ack : () => { };
    try {
      const usuario = socket.data.usuario;
      if (!usuario) return responder({ ok: false, erro: 'Login necessário.' });

      const pedidoId = (dados && typeof dados === 'object') ? dados.pedidoId : dados;
      const corrida = await dadosDaCorrida(pedidoId);
      if (!corrida) return responder({ ok: false, erro: 'Corrida não encontrada.' });

      const motoristaId = await motoristaIdDoSocket(socket);
      const permitido =
        ehAdminSocket(usuario) ||
        (corrida.clienteId && corrida.clienteId === String(usuario.id)) ||
        (motoristaId && corrida.motoristaId === motoristaId);

      if (!permitido) return responder({ ok: false, erro: 'Sem acesso a esta corrida.' });

      // Uma corrida por vez: sai das salas de corridas anteriores
      for (const sala of socket.rooms) {
        if (sala.startsWith('corrida:') && sala !== salaCorrida(corrida.id)) socket.leave(sala);
      }
      socket.join(salaCorrida(corrida.id));
      responder({ ok: true, status: corrida.status });

      // Quem entra agora já recebe a última posição conhecida do carro
      const ultima = ultimaPosicaoPorCorrida.get(corrida.id);
      if (ultima && Date.now() - ultima.em < 2 * 60 * 1000) {
        socket.emit('posicao_corrida', ultima.dados);
      }
    } catch (err) {
      responder({ ok: false, erro: 'Falha ao entrar na corrida.' });
    }
  });

  socket.on('sair_corrida', (dados) => {
    const pedidoId = (dados && typeof dados === 'object') ? dados.pedidoId : dados;
    if (pedidoId) socket.leave(salaCorrida(String(pedidoId)));
  });

  // GPS do motorista: só é aceito de um motorista logado, e só vai para quem pode ver
  socket.on('posicao_motorista', async (dados) => {
    try {
      const motoristaId = await motoristaIdDoSocket(socket);
      if (!motoristaId) return;

      const agora = Date.now();
      if (socket.data.ultimoGps && agora - socket.data.ultimoGps < INTERVALO_MIN_GPS_MS) return;
      socket.data.ultimoGps = agora;

      const lat = Number(dados?.lat);
      const lng = Number(dados?.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
      if (lat === 0 && lng === 0) return;

      const headingBruto = Number(dados?.heading);
      const velocidade = Number(dados?.velocidadeKmh);

      const pacote = {
        motoristaId,
        lat,
        lng,
        heading: Number.isFinite(headingBruto) ? ((headingBruto % 360) + 360) % 360 : 0,
        velocidadeKmh: Number.isFinite(velocidade) && velocidade >= 0 ? Math.min(velocidade, 250) : 0,
        emCorrida: Boolean(dados?.pedidoId),
        atualizadoEm: new Date(agora).toISOString()
      };

      // Radar do painel admin
      io.to(SALA_ADMINS).emit('posicao_motorista', pacote);

      // Passageiro da corrida (somente se este motorista for mesmo o da corrida)
      if (dados?.pedidoId) {
        const corrida = await dadosDaCorrida(dados.pedidoId);
        if (corrida && corrida.motoristaId === motoristaId && STATUS_RASTREAVEIS.includes(corrida.status)) {
          const paraPassageiro = { ...pacote, pedidoId: corrida.id, status: corrida.status };
          ultimaPosicaoPorCorrida.set(corrida.id, { dados: paraPassageiro, em: agora });
          io.to(salaCorrida(corrida.id)).emit('posicao_corrida', paraPassageiro);
        }
      }
    } catch (err) {
      // GPS perdido não derruba nada
    }
  });

  // "Cheguei": só o motorista da corrida consegue avisar o passageiro
  socket.on('motorista_chegou', async (dados) => {
    try {
      const motoristaId = await motoristaIdDoSocket(socket);
      if (!motoristaId) return;
      const corrida = await dadosDaCorrida(dados?.pedidoId);
      if (corrida && corrida.motoristaId === motoristaId) {
        io.to(salaCorrida(corrida.id)).emit('motorista_chegou_local', { pedidoId: corrida.id });
      }
    } catch (err) { }
  });
  // Aceite, embarque, finalização e cancelamento só saem do servidor, pelas rotas oficiais.
});

app.use((req, res, next) => {
  req.io = io;
  next();
});

app.use(cors(corsOpcoes));

function criarLimitador({ janelaMs, max, mensagem }) {
  const acessos = new Map();

  setInterval(() => {
    const agora = Date.now();
    for (const [chave, reg] of acessos) {
      if (reg.reinicia <= agora) acessos.delete(chave);
    }
  }, janelaMs).unref();

  return (req, res, next) => {
    if (req.method !== 'POST') return next();

    const agora = Date.now();
    let reg = acessos.get(req.ip);
    if (!reg || reg.reinicia <= agora) {
      reg = { n: 0, reinicia: agora + janelaMs };
      acessos.set(req.ip, reg);
    }

    reg.n += 1;
    if (reg.n > max) {
      res.setHeader('Retry-After', Math.ceil((reg.reinicia - agora) / 1000));
      return res.status(429).json({ erro: mensagem });
    }
    next();
  };
}

const limitarLogin = criarLimitador({
  janelaMs: 15 * 60 * 1000,
  max: 20,
  mensagem: 'Muitas tentativas de login. Tente novamente em alguns minutos.'
});

const limitarCadastro = criarLimitador({
  janelaMs: 60 * 60 * 1000,
  max: 10,
  mensagem: 'Muitos cadastros feitos deste dispositivo. Tente novamente mais tarde.'
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// ============================================================================
// SINCRONIZAÇÃO DAS TABELAS NO NEON POSTGRESQL
// ============================================================================
async function inicializarBanco() {
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS usuarios (
        id TEXT PRIMARY KEY,
        nome TEXT NOT NULL,
        email TEXT UNIQUE,
        telefone TEXT UNIQUE,
        cpf TEXT UNIQUE,
        data_nascimento DATE,
        contato_emergencia_nome TEXT,
        contato_emergencia_tel TEXT,
        foto_perfil_url TEXT,
        senha_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'cliente',
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS motoristas (
        id TEXT PRIMARY KEY,
        usuario_id TEXT,
        nome TEXT NOT NULL,
        email TEXT UNIQUE,
        telefone TEXT UNIQUE,
        cpf TEXT UNIQUE,
        data_nascimento DATE,
        senha_hash TEXT,
        cnh_numero TEXT,
        categoria TEXT DEFAULT 'carro',
        veiculo_modelo TEXT,
        veiculo_placa TEXT,
        veiculo_cor TEXT,
        veiculo_ano TEXT,
        saldo_carteira NUMERIC(10,2) DEFAULT 0.00,
        status_online BOOLEAN DEFAULT FALSE,
        status_aprovacao TEXT DEFAULT 'aprovado',
        motivo_recusa TEXT,
        doc_cnh_url TEXT,
        doc_crlv_url TEXT,
        foto_perfil_url TEXT,
        chave_pix_padrao TEXT,
        codigo_voz TEXT DEFAULT 'Zank',
        avaliacao_media NUMERIC(3,2) DEFAULT 5.00,
        total_avaliacoes INT DEFAULT 0,
        total_corridas INT DEFAULT 0,
        nivel TEXT DEFAULT 'bronze',
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS pedidos (
        id TEXT PRIMARY KEY,
        cliente_id TEXT,
        motorista_id TEXT,
        motorista_nome TEXT,
        motorista_telefone TEXT,
        motorista_veiculo TEXT,
        motorista_placa TEXT,
        tipo TEXT,
        sub_tipo_id TEXT,
        sub_tipo_label TEXT,
        origem_endereco TEXT,
        destino_endereco TEXT,
        origem_lat NUMERIC,
        origem_lng NUMERIC,
        destino_lat NUMERIC,
        destino_lng NUMERIC,
        distancia_km NUMERIC,
        duracao_min NUMERIC,
        valor_total NUMERIC(10,2),
        valor_adicionais NUMERIC(10,2) DEFAULT 0.00,
        metodo_pgto TEXT,
        observacao TEXT,
        cupom_codigo VARCHAR(40),
        paradas JSONB DEFAULT '[]'::jsonb,
        agendado_para TIMESTAMP WITH TIME ZONE,
        status TEXT DEFAULT 'pendente',
        motivo_cancelamento TEXT,
        cancelado_por TEXT,
        embarque_em TIMESTAMP,
        concluido_em TIMESTAMP,
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS demandas_nao_atendidas (
        id SERIAL PRIMARY KEY,
        pedido_id TEXT,
        bairro TEXT NOT NULL DEFAULT 'Centro / Não informado',
        cidade TEXT,
        origem_endereco TEXT,
        destino_endereco TEXT,
        lat NUMERIC,
        lng NUMERIC,
        dia_semana INT,
        hora_dia INT,
        faixa_horario TEXT,
        motivo TEXT DEFAULT 'sem_aceite',
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS avaliacoes (
        id SERIAL PRIMARY KEY,
        pedido_id TEXT NOT NULL,
        cliente_id TEXT,
        motorista_id TEXT,
        nota INT NOT NULL,
        comentario TEXT,
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS mensagens_chat (
        id SERIAL PRIMARY KEY,
        pedido_id TEXT NOT NULL,
        remetente_id TEXT NOT NULL,
        remetente_nome TEXT NOT NULL,
        mensagem TEXT NOT NULL,
        enviado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS configuracoes_plataforma (
        chave TEXT PRIMARY KEY,
        valor JSONB NOT NULL,
        atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS saques_motoristas (
        id SERIAL PRIMARY KEY,
        motorista_id TEXT NOT NULL,
        motorista_nome TEXT,
        chave_pix TEXT NOT NULL,
        tipo_chave TEXT DEFAULT 'cpf',
        valor NUMERIC(10,2) NOT NULL,
        status TEXT DEFAULT 'pendente',
        comprovante_url TEXT,
        motivo_recusa TEXT,
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        solicitado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        pago_em TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS cupons_desconto (
        id SERIAL PRIMARY KEY,
        codigo VARCHAR(30) UNIQUE NOT NULL,
        tipo VARCHAR(20) NOT NULL DEFAULT 'fixo',
        valor NUMERIC(10, 2) NOT NULL,
        limite_usos INTEGER DEFAULT 100,
        usos_atuais INTEGER DEFAULT 0,
        expira_em TIMESTAMP WITH TIME ZONE,
        ativo BOOLEAN DEFAULT TRUE,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS notificacoes_globais (
        id SERIAL PRIMARY KEY,
        titulo VARCHAR(120) NOT NULL,
        mensagem TEXT NOT NULL,
        publico VARCHAR(20) NOT NULL DEFAULT 'todos',
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS incidentes_seguranca (
        id SERIAL PRIMARY KEY,
        pedido_id VARCHAR(50),
        usuario_id TEXT,
        tipo_alerta VARCHAR(50) NOT NULL,
        descricao TEXT,
        resolvido BOOLEAN DEFAULT FALSE,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS zonas_risco (
        id SERIAL PRIMARY KEY,
        nome VARCHAR(100) NOT NULL,
        descricao TEXT,
        nivel_risco VARCHAR(20) DEFAULT 'alto',
        raio_metros INT DEFAULT 500,
        lat NUMERIC NOT NULL,
        lng NUMERIC NOT NULL,
        horario_inicio TIME DEFAULT '20:00:00',
        horario_fim TIME DEFAULT '05:00:00',
        ativo BOOLEAN DEFAULT TRUE,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS logs_erros_sistema (
        id SERIAL PRIMARY KEY,
        origem VARCHAR(40) DEFAULT 'backend',
        rota VARCHAR(150),
        mensagem TEXT NOT NULL,
        stack TEXT,
        criado_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`
      CREATE TABLE IF NOT EXISTS patrocinadores_banners (
        id SERIAL PRIMARY KEY,
        nome_empresa TEXT NOT NULL,
        titulo_oferta TEXT NOT NULL,
        categoria TEXT DEFAULT 'destaque',
        descricao TEXT,
        cupom_codigo TEXT,
        whatsapp_link TEXT,
        imagem_base64 TEXT NOT NULL,
        exibir_popup BOOLEAN DEFAULT TRUE,
        prioridade INT DEFAULT 1,
        ativo BOOLEAN DEFAULT TRUE,
        visualizacoes INT DEFAULT 0,
        cliques INT DEFAULT 0,
        plano TEXT,
        valor_pago NUMERIC(10,2) DEFAULT 0.00,
        pix_txid TEXT,
        expira_em TIMESTAMP WITH TIME ZONE,
        criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS usuario_id TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS foto_perfil_url TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_ano TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS veiculo_cor TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS chave_pix_padrao TEXT;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS codigo_voz TEXT DEFAULT 'Zank';`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS total_corridas INT DEFAULT 0;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS nivel TEXT DEFAULT 'bronze';`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS em_pausa BOOLEAN DEFAULT FALSE;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS pausa_ate TIMESTAMP;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS destino_casa_lat NUMERIC;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS destino_casa_lng NUMERIC;`;
    await sql`ALTER TABLE motoristas ADD COLUMN IF NOT EXISTS destino_casa_ativo BOOLEAN DEFAULT FALSE;`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS embarque_em TIMESTAMP;`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS concluido_em TIMESTAMP;`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS observacao TEXT;`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cupom_codigo VARCHAR(40);`;
    await sql`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS paradas JSONB DEFAULT '[]'::jsonb;`;
    await sql`ALTER TABLE saques_motoristas ADD COLUMN IF NOT EXISTS criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP;`;
    await sql`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS foto_perfil_url TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS plano TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS valor_pago NUMERIC(10,2) DEFAULT 0.00;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS pix_txid TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS expira_em TIMESTAMP WITH TIME ZONE;`;

    console.log('✅ Banco de dados Neon PostgreSQL sincronizado com sucesso.');
  } catch (e) {
    console.error('Erro na sincronização de tabelas:', e.message);
  }
}
inicializarBanco();

// ============================================================================
// ROTAS BASE, TARIFAS E PUBLICIDADE DE PATROCINADORES
// ============================================================================
app.get('/', (req, res) => {
  res.json({
    status: 'HUBy API Online (Conta Corporativa)',
    versao: '2.5.0',
    sentryAtivo: Boolean(process.env.SENTRY_DSN),
    banco: 'Neon PostgreSQL'
  });
});

app.get('/api/config/tarifas', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const tarifas = await lerTarifasDoBanco();

  res.json({
    ...tarifas,
    taxa_plataforma: tarifas.taxa_plataforma ?? 15,
    km_carro: tarifas.carro?.km,
    km_moto: tarifas.moto?.km,
    km_entrega: tarifas.entrega?.km,
    tarifas
  });
});

function autenticarAdminLocal(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ erro: 'Token não fornecido.' });
  const token = authHeader.replace('Bearer ', '').trim();
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || decoded.funcao || '').toLowerCase();
    if (role !== 'admin' && role !== 'administrador') {
      return res.status(403).json({ erro: 'Acesso restrito ao administrador.' });
    }
    req.usuario = decoded;
    next();
  } catch (e) {
    return res.status(401).json({ erro: 'Sessão inválida ou expirada.' });
  }
}

async function obterTokenMercadoPagoBackend() {
  if (process.env.MP_ACCESS_TOKEN) return process.env.MP_ACCESS_TOKEN;
  try {
    const rows = await sql`
      SELECT valor::text AS valor_txt FROM configuracoes_plataforma
      WHERE chave = 'gateway_mercadopago' LIMIT 1;
    `;
    const gw = extrairObjetoJSONB(rows[0]?.valor_txt, {});
    return gw.access_token || '';
  } catch (e) {
    return '';
  }
}

app.get('/api/patrocinadores/ativos', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const lista = await sql`
      SELECT id, nome_empresa, titulo_oferta, categoria, descricao, cupom_codigo,
             whatsapp_link, imagem_base64, exibir_popup, prioridade
      FROM patrocinadores_banners
      WHERE ativo = TRUE
        AND (expira_em IS NULL OR expira_em > CURRENT_TIMESTAMP)
      ORDER BY prioridade DESC, id DESC;
    `;
    res.json(lista);
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao carregar patrocinadores.' });
  }
});

// ----------------------------------------------------------------------------
// Proteções do portal de anúncios (anuncie.html é público, sem login)
// ----------------------------------------------------------------------------
const limitarCheckoutBanner = criarLimitador({
  janelaMs: 60 * 60 * 1000,
  max: 5,
  mensagem: 'Muitos pedidos de anúncio deste aparelho. Tente novamente em 1 hora.'
});

const limitarInteracaoBanner = criarLimitador({
  janelaMs: 15 * 60 * 1000,
  max: 120,
  mensagem: 'Muitas interações. Aguarde alguns minutos.'
});

const MAX_IMAGEM_BANNER = 1_500_000; // ~1 MB em base64

function imagemBannerValida(valor) {
  return typeof valor === 'string'
    && /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(valor)
    && valor.length <= MAX_IMAGEM_BANNER;
}

// Aceita o número (89999999999) ou o link (https://wa.me/...). Vazio = sem WhatsApp. null = inválido.
function normalizarWhatsappBanner(valor) {
  const v = String(valor || '').trim();
  if (!v) return '';
  if (/^https:\/\/(wa\.me|api\.whatsapp\.com)\/[^\s"'<>]{1,300}$/i.test(v)) return v;
  const digitos = v.replace(/\D/g, '');
  if (digitos.length < 10 || digitos.length > 13) return null;
  return `https://wa.me/${digitos.startsWith('55') ? digitos : `55${digitos}`}`;
}
const textoBanner = (valor, max) => String(valor ?? '').replace(/[<>]/g, '').trim().slice(0, max);


// ============================================================================
// CONFIGURAÇÃO DO PORTAL DO PARCEIRO (editável no painel admin)
// Contato, textos da página anuncie.html e os pacotes/planos de banner.
// ============================================================================
const PORTAL_PARCEIROS_PADRAO = {
  portal_aberto: true,
  aceitar_pix: true,
  whatsapp: '',
  mensagem_whatsapp: 'Olá, HUBy! Tenho uma empresa e quero ser parceiro e anunciar no app.',
  email_contato: 'hubymovi@gmail.com',
  hero_titulo: 'Sua empresa na tela de quem anda pela cidade.',
  hero_texto: 'Publique o banner da sua loja dentro do app HUBy. Os passageiros veem sua oferta e falam com você direto no WhatsApp, com um toque.',
  planos: [
    {
      id: 'mensal_vip',
      nome: 'Mensal VIP',
      descricao: 'Máxima visibilidade: aparece logo que o passageiro abre o app.',
      valor: 150,
      popup: true,
      prioridade: 10,
      fita: '🔥 Mais escolhido',
      ativo: true,
      beneficios: [
        'Banner na vitrine de parceiros',
        'Destaque no pop-up ao abrir o app',
        'Prioridade na ordem de exibição',
        'Botão direto para o seu WhatsApp',
        'Cupom de desconto exclusivo'
      ]
    },
    {
      id: 'mensal_vitrine',
      nome: 'Vitrine Local',
      descricao: 'Presença fixa na vitrine, ideal para começar.',
      valor: 90,
      popup: false,
      prioridade: 5,
      fita: '',
      ativo: true,
      beneficios: [
        'Banner fixo na vitrine de parceiros',
        'Botão direto para o seu WhatsApp',
        'Cupom promocional opcional'
      ]
    }
  ]
};

const MAX_PLANOS_PORTAL = 4;
const textoPortal = (valor, max) => String(valor ?? '').replace(/[<>]/g, '').trim().slice(0, max);

function normalizarPlanoPortal(p, indice) {
  const idBruto = String(p?.id || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 30);
  const id = idBruto.length >= 2 ? idBruto : `plano_${indice + 1}`;
  const valor = Math.round(Number(p?.valor) * 100) / 100;
  const prioridade = Math.round(Number(p?.prioridade));
  const beneficios = (Array.isArray(p?.beneficios) ? p.beneficios : String(p?.beneficios || '').split('\n'))
    .map((b) => textoPortal(b, 80))
    .filter(Boolean)
    .slice(0, 8);

  return {
    id,
    nome: textoPortal(p?.nome, 40) || `Plano ${indice + 1}`,
    descricao: textoPortal(p?.descricao, 140),
    valor: Number.isFinite(valor) ? valor : 0,
    popup: Boolean(p?.popup),
    prioridade: Number.isFinite(prioridade) ? Math.min(Math.max(prioridade, 1), 10) : 5,
    fita: textoPortal(p?.fita, 30),
    ativo: p?.ativo !== false,
    beneficios
  };
}

function normalizarConfigPortal(bruto) {
  const c = { ...PORTAL_PARCEIROS_PADRAO, ...(bruto && typeof bruto === 'object' ? bruto : {}) };
  const planosBrutos = Array.isArray(c.planos) && c.planos.length ? c.planos : PORTAL_PARCEIROS_PADRAO.planos;

  const vistos = new Set();
  const planos = planosBrutos.slice(0, MAX_PLANOS_PORTAL).map(normalizarPlanoPortal).map((p, i) => {
    if (vistos.has(p.id)) p.id = `${p.id}_${i + 1}`;
    vistos.add(p.id);
    return p;
  });

  return {
    portal_aberto: c.portal_aberto !== false,
    aceitar_pix: c.aceitar_pix !== false,
    whatsapp: String(c.whatsapp || '').replace(/\D/g, '').slice(0, 13),
    mensagem_whatsapp: textoPortal(c.mensagem_whatsapp, 200) || PORTAL_PARCEIROS_PADRAO.mensagem_whatsapp,
    email_contato: textoPortal(c.email_contato, 120),
    hero_titulo: textoPortal(c.hero_titulo, 90) || PORTAL_PARCEIROS_PADRAO.hero_titulo,
    hero_texto: textoPortal(c.hero_texto, 260) || PORTAL_PARCEIROS_PADRAO.hero_texto,
    planos
  };
}

let cachePortalParceiros = { dados: null, em: 0 };

async function lerConfigPortal() {
  if (cachePortalParceiros.dados && Date.now() - cachePortalParceiros.em < 60 * 1000) {
    return cachePortalParceiros.dados;
  }
  let dados = normalizarConfigPortal(null);
  try {
    const rows = await sql`
      SELECT valor::text AS valor_txt FROM configuracoes_plataforma
      WHERE chave = 'portal_parceiros' LIMIT 1;
    `;
    if (rows.length) dados = normalizarConfigPortal(extrairObjetoJSONB(rows[0].valor_txt, {}));
  } catch (e) {
    console.warn('Aviso ao ler config do portal de parceiros:', e.message);
  }
  cachePortalParceiros = { dados, em: Date.now() };
  return dados;
}

// Plano escolhido pela empresa (só planos ativos e com valor válido)
async function obterPlanoPortal(idPlano) {
  const cfg = await lerConfigPortal();
  const ativos = cfg.planos.filter((p) => p.ativo && p.valor >= 1);
  return ativos.find((p) => p.id === String(idPlano || '')) || null;
}

// Público: a página anuncie.html e o botão do app leem daqui
app.get('/api/parceiros/config', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const cfg = await lerConfigPortal();
    res.json({ ...cfg, planos: cfg.planos.filter((p) => p.ativo && p.valor >= 1) });
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao carregar o portal de parceiros.' });
  }
});

// Admin: lê tudo (inclusive planos pausados)
app.get('/api/parceiros/admin/config', autenticarAdminLocal, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    cachePortalParceiros = { dados: null, em: 0 };
    res.json(await lerConfigPortal());
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao carregar a configuração.' });
  }
});

// Admin: salva contato, textos e pacotes
app.put('/api/parceiros/admin/config', autenticarAdminLocal, async (req, res) => {
  try {
    const b = req.body || {};
    if (!Array.isArray(b.planos) || !b.planos.length) {
      return res.status(400).json({ erro: 'Cadastre pelo menos 1 pacote.' });
    }
    if (b.planos.length > MAX_PLANOS_PORTAL) {
      return res.status(400).json({ erro: `Máximo de ${MAX_PLANOS_PORTAL} pacotes.` });
    }
    const zap = String(b.whatsapp || '').replace(/\D/g, '');
    if (zap && (zap.length < 10 || zap.length > 13)) {
      return res.status(400).json({ erro: 'WhatsApp inválido. Use DDD + número (ex.: 89999999999).' });
    }
    for (const p of b.planos) {
      const v = Number(p?.valor);
      if (!textoPortal(p?.nome, 40)) return res.status(400).json({ erro: 'Todo pacote precisa de um nome.' });
      if (!Number.isFinite(v) || v < 1 || v > 10000) {
        return res.status(400).json({ erro: `Valor inválido no pacote "${textoPortal(p?.nome, 40)}". Use entre R$ 1 e R$ 10.000.` });
      }
    }

    const cfg = normalizarConfigPortal(b);
    if (!cfg.planos.some((p) => p.ativo)) {
      return res.status(400).json({ erro: 'Deixe pelo menos 1 pacote ativo.' });
    }

    const jsonTexto = JSON.stringify(cfg);
    await sql`
      INSERT INTO configuracoes_plataforma (chave, valor, atualizado_em)
      VALUES ('portal_parceiros', (${jsonTexto}::text)::jsonb, CURRENT_TIMESTAMP)
      ON CONFLICT (chave) DO UPDATE
      SET valor = (${jsonTexto}::text)::jsonb, atualizado_em = CURRENT_TIMESTAMP;
    `;
    cachePortalParceiros = { dados: cfg, em: Date.now() };
    res.json({ sucesso: true, config: cfg });
  } catch (err) {
    console.error('Erro ao salvar config do portal de parceiros:', err);
    res.status(500).json({ erro: 'Falha ao salvar a configuração.' });
  }
});
// ============================================================================
// RELATÓRIO FINANCEIRO MENSAL (para a contabilidade) — só admin
// GET /api/admin/relatorio-financeiro?mes=2026-11            → resumo + linhas (JSON)
// GET /api/admin/relatorio-financeiro?mes=2026-11&formato=csv&tipo=corridas|publicidade
// Corridas: valor total, comissão HUBy e repasse ao motorista, por forma de pagamento.
// Publicidade: banners pagos por Pix + cada cobrança mensal das assinaturas no cartão.
// ============================================================================
function intervaloDoMes(mesTxt) {
  const m = String(mesTxt || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  if (mes < 1 || mes > 12 || ano < 2024 || ano > 2100) return null;
  const inicio = `${m[1]}-${m[2]}-01 00:00:00`;
  const prox = mes === 12 ? `${ano + 1}-01-01 00:00:00` : `${ano}-${String(mes + 1).padStart(2, '0')}-01 00:00:00`;
  return { inicio, fim: prox };
}

const dinheiro = (v) => Number((Number(v) || 0).toFixed(2));

async function montarRelatorioFinanceiro(mesTxt) {
  const faixa = intervaloDoMes(mesTxt);
  if (!faixa) return null;

  const tarifas = await lerTarifasDoBanco().catch(() => ({}));
  const taxaPadrao = Number(tarifas?.taxa_plataforma ?? 15);

  // Datas convertidas para o horário de Brasília antes de filtrar o mês
  const corridasRaw = await sql`
    WITH t AS (
      SELECT pedido_id,
        SUM(CASE WHEN tipo_transacao = 'desconto_comissao_viagem_especie' THEN -valor ELSE 0 END) AS comissao_especie,
        SUM(CASE WHEN tipo_transacao IN ('credito_corrida_pix_mp', 'repasse_conclusao_admin') THEN valor ELSE 0 END) AS repasse_registrado,
        SUM(CASE WHEN tipo_transacao = 'comissao_split_mp' THEN valor ELSE 0 END) AS comissao_split
      FROM transacoes_carteira
      WHERE tipo_usuario = 'motorista'
      GROUP BY pedido_id
    )
    SELECT p.id, p.sub_tipo_label, p.tipo,
           COALESCE(p.forma_pagamento, p.metodo_pgto, '') AS forma,
           p.valor_total, p.motorista_id, p.motorista_nome,
           to_char((p.concluido_em::timestamptz AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM-DD HH24:MI') AS data_local,
           COALESCE(t.comissao_especie, 0) AS comissao_especie,
           COALESCE(t.repasse_registrado, 0) AS repasse_registrado,
           COALESCE(t.comissao_split, 0) AS comissao_split
    FROM pedidos p
    LEFT JOIN t ON t.pedido_id = p.id::text
    WHERE LOWER(p.status) = 'concluido'
      AND p.concluido_em IS NOT NULL
      AND (p.concluido_em::timestamptz AT TIME ZONE 'America/Sao_Paulo') >= ${faixa.inicio}::timestamp
      AND (p.concluido_em::timestamptz AT TIME ZONE 'America/Sao_Paulo') < ${faixa.fim}::timestamp
    ORDER BY p.concluido_em;
  `;
  const corridas = corridasRaw.map((c) => {
    const valor = dinheiro(c.valor_total);
    let comissao;
    let calculo = 'registrado';
    const ehSplit = Number(c.comissao_split) > 0;
    if (ehSplit) {
      comissao = dinheiro(c.comissao_split);
    } else if (Number(c.comissao_especie) > 0) {
      comissao = dinheiro(c.comissao_especie);
    } else if (Number(c.repasse_registrado) > 0) {
      comissao = dinheiro(valor - Number(c.repasse_registrado));
    } else {
      comissao = dinheiro((valor * taxaPadrao) / 100);
      calculo = 'estimado';
    }
    const forma = String(c.forma || '').toLowerCase();
    const recebimento = ehSplit
      ? 'Split: comissão na conta HUBy, resto na conta MP do motorista'
      : (forma === 'pix_mp' ? 'Conta HUBy (Mercado Pago)' : 'Direto ao motorista');
    return {
      id: c.id,
      data: c.data_local,
      categoria: c.sub_tipo_label || c.tipo || '',
      forma_pagamento: forma || 'nao_informada',
      recebimento,
      valor_total: valor,
      comissao_huby: comissao,
      repasse_motorista: dinheiro(valor - comissao),
      motorista: c.motorista_nome || c.motorista_id || '',
      calculo
    };
  });

  const pixBanners = await sql`
    SELECT b.id, b.nome_empresa, b.plano, b.valor_pago, b.email_contato,
           to_char((b.criado_em::timestamptz AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM-DD HH24:MI') AS data_local
    FROM patrocinadores_banners b
    WHERE b.pix_txid IS NOT NULL
      AND b.assinatura_id IS NULL
      AND b.expira_em IS NOT NULL
      AND (b.criado_em::timestamptz AT TIME ZONE 'America/Sao_Paulo') >= ${faixa.inicio}::timestamp
      AND (b.criado_em::timestamptz AT TIME ZONE 'America/Sao_Paulo') < ${faixa.fim}::timestamp
    ORDER BY b.criado_em;
  `;

  const assinaturas = await sql`
    SELECT r.banner_id, r.empresa, r.plano, r.valor, b.email_contato,
           to_char((r.pago_em AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM-DD HH24:MI') AS data_local
    FROM receitas_publicidade r
    LEFT JOIN patrocinadores_banners b ON b.id = r.banner_id
    WHERE (r.pago_em AT TIME ZONE 'America/Sao_Paulo') >= ${faixa.inicio}::timestamp
      AND (r.pago_em AT TIME ZONE 'America/Sao_Paulo') < ${faixa.fim}::timestamp
    ORDER BY r.pago_em;
  `;

  const publicidade = [
    ...pixBanners.map((b) => ({
      banner_id: b.id, data: b.data_local, empresa: b.nome_empresa, plano: b.plano,
      forma_pagamento: 'Pix (30 dias)', valor: dinheiro(b.valor_pago), email: b.email_contato || ''
    })),
    ...assinaturas.map((a) => ({
      banner_id: a.banner_id, data: a.data_local, empresa: a.empresa, plano: a.plano,
      forma_pagamento: 'Assinatura cartão (mensal)', valor: dinheiro(a.valor), email: a.email_contato || ''
    }))
  ].sort((x, y) => String(x.data).localeCompare(String(y.data)));

  const soma = (lista, campo) => dinheiro(lista.reduce((t, i) => t + Number(i[campo] || 0), 0));
  const porConta = corridas.filter((c) => c.recebimento.startsWith('Conta HUBy'));
  const diretas = corridas.filter((c) => c.recebimento === 'Direto ao motorista');

  const resumo = {
    mes: mesTxt,
    corridas: {
      quantidade: corridas.length,
      valor_total_corridas: soma(corridas, 'valor_total'),
      comissao_huby: soma(corridas, 'comissao_huby'),
      repasse_motoristas: soma(corridas, 'repasse_motorista'),
      recebidas_na_conta_huby: { quantidade: porConta.length, valor: soma(porConta, 'valor_total'), repasse: soma(porConta, 'repasse_motorista') },
      pagas_direto_ao_motorista: { quantidade: diretas.length, valor: soma(diretas, 'valor_total'), comissao_a_receber: soma(diretas, 'comissao_huby') },
      com_comissao_estimada: corridas.filter((c) => c.calculo === 'estimado').length
    },
    publicidade: {
      quantidade: publicidade.length,
      valor_total: soma(publicidade, 'valor')
    },
    receita_huby_total: dinheiro(soma(corridas, 'comissao_huby') + soma(publicidade, 'valor'))
  };

  return { resumo, corridas, publicidade };
}

function paraCSV(linhas, colunas) {
  const celula = (v) => {
    if (typeof v === 'number') return v.toFixed(2).replace('.', ',');
    const txt = String(v ?? '').replace(/"/g, '""');
    return /[;"\n]/.test(txt) ? `"${txt}"` : txt;
  };
  const cabecalho = colunas.map((c) => c.titulo).join(';');
  const corpo = linhas.map((l) => colunas.map((c) => celula(l[c.campo])).join(';'));
  return '\uFEFF' + [cabecalho, ...corpo].join('\r\n');
}

app.get('/api/admin/relatorio-financeiro', autenticarAdminLocal, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const mes = String(req.query.mes || '');
    const rel = await montarRelatorioFinanceiro(mes);
    if (!rel) return res.status(400).json({ erro: 'Informe o mês no formato AAAA-MM.' });

    if (String(req.query.formato) !== 'csv') return res.json(rel);

    const tipo = String(req.query.tipo || 'corridas');
    let csv;
    if (tipo === 'publicidade') {
      csv = paraCSV(rel.publicidade, [
        { titulo: 'Data', campo: 'data' },
        { titulo: 'Empresa', campo: 'empresa' },
        { titulo: 'Plano', campo: 'plano' },
        { titulo: 'Forma de pagamento', campo: 'forma_pagamento' },
        { titulo: 'Valor (R$)', campo: 'valor' },
        { titulo: 'E-mail', campo: 'email' },
        { titulo: 'Banner', campo: 'banner_id' }
      ]);
    } else {
      csv = paraCSV(rel.corridas, [
        { titulo: 'Data', campo: 'data' },
        { titulo: 'Corrida', campo: 'id' },
        { titulo: 'Categoria', campo: 'categoria' },
        { titulo: 'Forma de pagamento', campo: 'forma_pagamento' },
        { titulo: 'Recebimento', campo: 'recebimento' },
        { titulo: 'Valor total (R$)', campo: 'valor_total' },
        { titulo: 'Comissão HUBy (R$)', campo: 'comissao_huby' },
        { titulo: 'Repasse motorista (R$)', campo: 'repasse_motorista' },
        { titulo: 'Motorista', campo: 'motorista' },
        { titulo: 'Cálculo da comissão', campo: 'calculo' }
      ]);
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="huby-${tipo}-${mes}.csv"`);
    return res.send(csv);
  } catch (err) {
    console.error('Erro no relatório financeiro:', err);
    res.status(500).json({ erro: 'Falha ao gerar o relatório.' });
  }
});
// Banners criados pelo portal e NUNCA pagos são apagados depois de 24h (não enchem o banco)
async function limparBannersNaoPagos() {
  try {
    await sql`
      DELETE FROM patrocinadores_banners
      WHERE ativo = FALSE
        AND pix_txid IS NOT NULL
        AND expira_em IS NULL
        AND criado_em < NOW() - INTERVAL '24 hours';
    `;
  } catch (e) { }
}
setTimeout(limparBannersNaoPagos, 2 * 60 * 1000).unref();
setInterval(limparBannersNaoPagos, 6 * 60 * 60 * 1000).unref();

// Portal externo (anuncie.html): cria banner pendente e gera PIX no Mercado Pago
app.post('/api/patrocinadores/checkout-pix', limitarCheckoutBanner, async (req, res) => {
  try {
    const {
      plano = 'mensal_vip',
      nome_empresa,
      titulo_oferta,
      categoria = 'destaque',
      descricao = '',
      cupom_codigo = '',
      whatsapp_link = '',
      imagem_base64
    } = req.body || {};

    if (!textoBanner(nome_empresa, 100) || !textoBanner(titulo_oferta, 120) || !imagem_base64) {
      return res.status(400).json({ erro: 'Preencha o nome da empresa, o título da oferta e a arte do banner.' });
    }
    if (!imagemBannerValida(imagem_base64)) {
      return res.status(400).json({ erro: 'A arte precisa ser uma imagem (JPG, PNG ou WEBP) de até 1 MB.' });
    }
    const whatsappFinal = normalizarWhatsappBanner(whatsapp_link);
    if (whatsappFinal === null) {
      return res.status(400).json({ erro: 'WhatsApp inválido. Use DDD + número (ex.: 89999999999).' });
    }
    const cfgPortal = await lerConfigPortal();
    if (!cfgPortal.portal_aberto || !cfgPortal.aceitar_pix) {
      return res.status(403).json({ erro: 'O pagamento por Pix não está disponível no momento.' });
    }
    const planoCfg = await obterPlanoPortal(plano);
    if (!planoCfg) {
      return res.status(400).json({ erro: 'Pacote indisponível. Atualize a página e escolha outro.' });
    }
    const valorPlano = planoCfg.valor;
    const exibirPopup = planoCfg.popup;
    const prioridade = planoCfg.prioridade;

    const [criado] = await sql`
      INSERT INTO patrocinadores_banners (
        nome_empresa, titulo_oferta, categoria, descricao, cupom_codigo,
        whatsapp_link, imagem_base64, exibir_popup, prioridade, ativo,
        plano, valor_pago
           ) VALUES (
        ${textoBanner(nome_empresa, 100)},
        ${textoBanner(titulo_oferta, 120)},
        ${textoBanner(categoria, 40) || 'destaque'},
        ${textoBanner(descricao, 500)},
        ${textoBanner(cupom_codigo, 30).toUpperCase()},
        ${whatsappFinal},
        ${imagem_base64},
        ${exibirPopup},
        ${prioridade},
        FALSE,
        ${planoCfg.id},
        ${valorPlano}
      )
      RETURNING id;
    `;

    const bannerId = criado.id;
    const referenciaBanner = `banner_${bannerId}`;

    const accessToken = await obterTokenMercadoPagoBackend();
    if (!accessToken) {
      return res.status(500).json({ erro: 'Gateway PIX não configurado no servidor.' });
    }

    const client = new MercadoPagoConfig({ accessToken });
    const payment = new Payment(client);
    const notificationUrl = `${process.env.API_URL || 'https://huby.onrender.com'}/api/carteira/webhook/mercadopago`;

    const mpRes = await payment.create({
      body: {
        transaction_amount: valorPlano,
        description: `HUBy Parceiros - ${String(nome_empresa).trim()} (#${referenciaBanner})`,
        external_reference: referenciaBanner,
        payment_method_id: 'pix',
        notification_url: notificationUrl,
        payer: {
          email: 'parceiros@huby.app.br',
          first_name: String(nome_empresa).trim().slice(0, 40),
          last_name: 'HUBy'
        }
      }
    });

    const pixInfo = mpRes.point_of_interaction?.transaction_data;
    const txid = String(mpRes.id);

    if (!pixInfo?.qr_code) {
      return res.status(500).json({ erro: 'Não foi possível gerar o código PIX.' });
    }

    await sql`UPDATE patrocinadores_banners SET pix_txid = ${txid} WHERE id = ${bannerId};`;

    try {
      await sql`
        INSERT INTO cobrancas_pix (txid, transacao_id, pedido_id, valor, status, pix_copia_cola, qr_code, qr_code_base64)
        VALUES (${txid}, ${txid}, ${referenciaBanner}, ${valorPlano}, 'pendente', ${pixInfo.qr_code}, ${pixInfo.qr_code}, ${pixInfo.qr_code_base64});
      `;
    } catch (ePix) { }

    return res.json({
      sucesso: true,
      banner_id: bannerId,
      txid,
      valor: valorPlano,
      qr_code: pixInfo.qr_code,
      qr_code_base64: pixInfo.qr_code_base64
    });
  } catch (err) {
    console.error('Erro em POST /api/patrocinadores/checkout-pix:', err);
    return res.status(500).json({ erro: 'Falha ao gerar PIX para o anúncio.' });
  }
});
// ============================================================================
// ASSINATURA MENSAL NO CARTÃO (Mercado Pago Assinaturas)
// A empresa preenche o portal, é levada para a página segura do Mercado Pago,
// cadastra o cartão e o Mercado Pago cobra sozinho todo mês.
// O banner fica no ar até a próxima cobrança (+3 dias de tolerância) e é
// renovado automaticamente a cada pagamento. Se a assinatura for cancelada,
// o banner sai do ar quando acabar o período já pago.
// ============================================================================
const URL_PORTAL_PARCEIROS = process.env.URL_PORTAL_PARCEIROS || 'https://hubymovi-01.github.io/HUBy/anuncie.html';
const DIAS_TOLERANCIA_ASSINATURA = 3;

async function garantirColunasAssinaturaBanner() {
  try {
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS assinatura_id TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS assinatura_status TEXT;`;
    await sql`ALTER TABLE patrocinadores_banners ADD COLUMN IF NOT EXISTS email_contato TEXT;`;
  } catch (e) {
    console.warn('Aviso ao preparar colunas de assinatura de banner:', e.message);
  }
}
garantirColunasAssinaturaBanner();

// Cada cobrança de banner vira uma linha aqui (base do relatório da contabilidade)
async function garantirTabelaReceitasPublicidade() {
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS receitas_publicidade (
        id SERIAL PRIMARY KEY,
        banner_id INTEGER,
        empresa TEXT,
        plano TEXT,
        origem TEXT,
        referencia TEXT UNIQUE,
        valor NUMERIC(10,2) NOT NULL,
        pago_em TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `;
  } catch (e) {
    console.warn('Aviso ao preparar tabela de receitas de publicidade:', e.message);
  }
}
garantirTabelaReceitasPublicidade();

async function registrarReceitaPublicidade({ bannerId, origem, referencia, valor }) {
  try {
    const valorNum = Number(valor);
    if (!referencia || !Number.isFinite(valorNum) || valorNum <= 0) return;
    await sql`
      INSERT INTO receitas_publicidade (banner_id, empresa, plano, origem, referencia, valor)
      SELECT b.id, b.nome_empresa, b.plano, ${origem}, ${referencia}, ${valorNum}
      FROM patrocinadores_banners b
      WHERE b.id = ${bannerId}
      ON CONFLICT (referencia) DO NOTHING;
    `;
  } catch (e) {
    console.warn('[receitas] Falha ao registrar receita de publicidade:', e.message);
  }
}

async function chamarApiMercadoPago(caminho, { method = 'GET', corpo = null } = {}) {
  const accessToken = await obterTokenMercadoPagoBackend();
  if (!accessToken) return { ok: false, status: 0, dados: { message: 'Gateway não configurado.' } };

  const controle = new AbortController();
  const timer = setTimeout(() => controle.abort(), 12000);
  try {
    const resp = await fetch(`https://api.mercadopago.com${caminho}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: corpo ? JSON.stringify(corpo) : undefined,
      signal: controle.signal
    });
    const dados = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, dados };
  } catch (err) {
    return { ok: false, status: 0, dados: { message: err.message } };
  } finally {
    clearTimeout(timer);
  }
}

// Confere no Mercado Pago como está a assinatura e atualiza o banner
async function sincronizarAssinaturaBanner(banner) {
  if (!banner?.assinatura_id) return banner;

  const { ok, dados } = await chamarApiMercadoPago(`/preapproval/${encodeURIComponent(banner.assinatura_id)}`);
  if (!ok) return banner;

  const status = String(dados.status || '').toLowerCase(); // pending | authorized | paused | cancelled
  const proximaCobranca = dados.next_payment_date ? new Date(dados.next_payment_date) : null;
  const vigenteAte = proximaCobranca && !Number.isNaN(proximaCobranca.getTime())
    ? new Date(proximaCobranca.getTime() + DIAS_TOLERANCIA_ASSINATURA * 24 * 60 * 60 * 1000)
    : new Date(Date.now() + (30 + DIAS_TOLERANCIA_ASSINATURA) * 24 * 60 * 60 * 1000);

  let atualizado;
  if (status === 'authorized') {
    [atualizado] = await sql`
      UPDATE patrocinadores_banners
      SET ativo = TRUE,
          assinatura_status = 'authorized',
          expira_em = GREATEST(COALESCE(expira_em, CURRENT_TIMESTAMP), ${vigenteAte})
      WHERE id = ${banner.id}
      RETURNING id, ativo, assinatura_status, expira_em, valor_pago;
    `;
    if (!banner.ativo) io.emit('patrocinadores_atualizados', { bannerId: banner.id, ativo: true });

    // Nova cobrança = a validade avançou (ou é a primeira). Registra 1 receita por mês por banner.
    const antes = banner.expira_em ? new Date(banner.expira_em).getTime() : 0;
    const depois = atualizado?.expira_em ? new Date(atualizado.expira_em).getTime() : 0;
    if (!antes || depois - antes > 24 * 60 * 60 * 1000) {
      const mesRef = new Date().toISOString().slice(0, 7);
      await registrarReceitaPublicidade({
        bannerId: banner.id,
        origem: 'assinatura_cartao',
        referencia: `assin_${banner.id}_${mesRef}`,
        valor: banner.valor_pago
      });
    }
  } else {
    // pending, paused ou cancelled: o banner continua só até o fim do período já pago (expira_em)
    [atualizado] = await sql`
      UPDATE patrocinadores_banners
      SET assinatura_status = ${status || 'desconhecido'}
      WHERE id = ${banner.id}
      RETURNING id, ativo, assinatura_status, expira_em, valor_pago;
    `;
  }
  return atualizado || banner;
}

// Portal externo (anuncie.html): cria o banner e a assinatura mensal no cartão
app.post('/api/patrocinadores/checkout-assinatura', limitarCheckoutBanner, async (req, res) => {
  let bannerId = null;
  try {
    const b = req.body || {};
    const cfgPortal = await lerConfigPortal();
    if (!cfgPortal.portal_aberto) {
      return res.status(403).json({ erro: 'As vagas para novos parceiros estão fechadas no momento.' });
    }
    const cfg = await obterPlanoPortal(b.plano);
    if (!cfg) {
      return res.status(400).json({ erro: 'Pacote indisponível. Atualize a página e escolha outro.' });
    }
    const plano = cfg.id;

    const nomeEmpresa = textoBanner(b.nome_empresa, 100);
    const tituloOferta = textoBanner(b.titulo_oferta, 120);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 254);
    const whatsapp = normalizarWhatsappBanner(b.whatsapp_link);

    if (!nomeEmpresa || !tituloOferta || !b.imagem_base64) {
      return res.status(400).json({ erro: 'Preencha o nome da empresa, o título da oferta e a arte do banner.' });
    }
    if (!imagemBannerValida(b.imagem_base64)) {
      return res.status(400).json({ erro: 'A arte precisa ser uma imagem (JPG, PNG ou WEBP) de até 1 MB.' });
    }
    if (whatsapp === null) {
      return res.status(400).json({ erro: 'WhatsApp inválido. Use DDD + número (ex.: 89999999999).' });
    }
    if (!/^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,}$/i.test(email)) {
      return res.status(400).json({ erro: 'Informe um e-mail válido (o mesmo da sua conta Mercado Pago).' });
    }

    const [criado] = await sql`
      INSERT INTO patrocinadores_banners (
        nome_empresa, titulo_oferta, categoria, descricao, cupom_codigo,
        whatsapp_link, imagem_base64, exibir_popup, prioridade, ativo,
        plano, valor_pago, email_contato, assinatura_status
      ) VALUES (
        ${nomeEmpresa},
        ${tituloOferta},
        ${textoBanner(b.categoria, 40) || 'destaque'},
        ${textoBanner(b.descricao, 500)},
        ${textoBanner(b.cupom_codigo, 30).toUpperCase()},
        ${whatsapp},
        ${b.imagem_base64},
        ${cfg.popup},
        ${cfg.prioridade},
        FALSE,
        ${plano},
        ${cfg.valor},
        ${email},
        'pending'
      )
      RETURNING id;
    `;
    bannerId = criado.id;

    const assinatura = await chamarApiMercadoPago('/preapproval', {
      method: 'POST',
      corpo: {
        reason: `HUBy Parceiros • ${cfg.nome}`,
        external_reference: `banner_${bannerId}`,
        payer_email: email,
        auto_recurring: {
          frequency: 1,
          frequency_type: 'months',
          transaction_amount: cfg.valor,
          currency_id: 'BRL'
        },
        back_url: `${URL_PORTAL_PARCEIROS}?retorno=assinatura&banner=${bannerId}`,
        status: 'pending'
      }
    });

    if (!assinatura.ok || !assinatura.dados?.init_point || !assinatura.dados?.id) {
      console.warn('[assinatura] Mercado Pago recusou a criação:', assinatura.status, JSON.stringify(assinatura.dados).slice(0, 300));
      await sql`DELETE FROM patrocinadores_banners WHERE id = ${bannerId};`;
      return res.status(502).json({ erro: 'Não foi possível iniciar a assinatura agora. Confira o e-mail e tente novamente.' });
    }

    await sql`
      UPDATE patrocinadores_banners
      SET assinatura_id = ${String(assinatura.dados.id)}
      WHERE id = ${bannerId};
    `;

    return res.json({
      sucesso: true,
      banner_id: bannerId,
      valor: cfg.valor,
      link_pagamento: assinatura.dados.init_point
    });
  } catch (err) {
    console.error('Erro em POST /api/patrocinadores/checkout-assinatura:', err);
    if (bannerId) {
      try { await sql`DELETE FROM patrocinadores_banners WHERE id = ${bannerId} AND assinatura_id IS NULL;`; } catch (e) { }
    }
    return res.status(500).json({ erro: 'Falha ao iniciar a assinatura.' });
  }
});

// Aviso automático do Mercado Pago (configure no painel MP: Webhooks → "Planos e assinaturas")
// O servidor sempre confere direto no Mercado Pago, então um aviso falso não ativa nada.
app.post('/api/patrocinadores/webhook-assinatura', async (req, res) => {
  try {
    const tipo = String(req.body?.type || req.query?.type || req.query?.topic || '');
    const idRecebido = String(req.body?.data?.id || req.query['data.id'] || req.query?.id || '').trim();
    if (!idRecebido || !/^[A-Za-z0-9_-]{4,80}$/.test(idRecebido)) return res.status(200).send('OK');

    let assinaturaId = idRecebido;
    if (tipo.includes('authorized_payment')) {
      const pg = await chamarApiMercadoPago(`/authorized_payments/${encodeURIComponent(idRecebido)}`);
      assinaturaId = String(pg.dados?.preapproval_id || '');
    }
    if (!assinaturaId) return res.status(200).send('OK');

    const [banner] = await sql`
      SELECT id, ativo, assinatura_id, assinatura_status, expira_em, valor_pago
      FROM patrocinadores_banners
      WHERE assinatura_id = ${assinaturaId}
      LIMIT 1;
    `;
    if (banner) await sincronizarAssinaturaBanner(banner);
    return res.status(200).send('OK');
  } catch (err) {
    console.warn('[assinatura] Erro no aviso do Mercado Pago:', err.message);
    return res.status(200).send('OK');
  }
});

// Rotina: renova os banners de assinatura perto do vencimento e apaga pedidos nunca pagos
async function rotinaAssinaturasBanners() {
  try {
    const perto = await sql`
      SELECT id, ativo, assinatura_id, assinatura_status, expira_em, valor_pago
      FROM patrocinadores_banners
      WHERE assinatura_id IS NOT NULL
        AND assinatura_status IN ('authorized', 'paused')
        AND (expira_em IS NULL OR expira_em < NOW() + INTERVAL '2 days')
      LIMIT 50;
    `;
    for (const banner of perto) {
      await sincronizarAssinaturaBanner(banner);
    }

    await sql`
      DELETE FROM patrocinadores_banners
      WHERE assinatura_id IS NOT NULL
        AND ativo = FALSE
        AND expira_em IS NULL
        AND COALESCE(assinatura_status, 'pending') = 'pending'
        AND criado_em < NOW() - INTERVAL '48 hours';
    `;
  } catch (e) {
    console.warn('[assinatura] Falha na rotina de renovação:', e.message);
  }
}
setTimeout(rotinaAssinaturasBanners, 3 * 60 * 1000).unref();
setInterval(rotinaAssinaturasBanners, 6 * 60 * 60 * 1000).unref();

// Consulta de status do banner no portal anuncie.html
app.get('/api/patrocinadores/status/:id', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ erro: 'ID inválido.' });
    }

    const rows = await sql`
      SELECT id, ativo, pix_txid, valor_pago, expira_em, assinatura_id, assinatura_status
      FROM patrocinadores_banners
      WHERE id = ${id}
      LIMIT 1;
    `;
    if (!rows.length) return res.status(404).json({ erro: 'Banner não encontrado.' });

    const banner = rows[0];

    // Assinatura no cartão: confere direto no Mercado Pago
    if (banner.assinatura_id && !banner.ativo) {
      const atual = await sincronizarAssinaturaBanner(banner);
      return res.json({
        id: atual.id,
        ativo: Boolean(atual.ativo),
        assinatura_status: atual.assinatura_status,
        expira_em: atual.expira_em
      });
    }

    if (!banner.ativo && banner.pix_txid) {
      const accessToken = await obterTokenMercadoPagoBackend();
      if (accessToken) {
        try {
          const client = new MercadoPagoConfig({ accessToken });
          const payment = new Payment(client);
          const info = await payment.get({ id: String(banner.pix_txid) });
          if (info?.status === 'approved') {
            const [ativado] = await sql`
              UPDATE patrocinadores_banners
              SET ativo = TRUE,
                  expira_em = COALESCE(expira_em, CURRENT_TIMESTAMP + INTERVAL '30 days')
              WHERE id = ${id}
              RETURNING id, ativo, pix_txid, valor_pago, expira_em;
            `;
            io.emit('patrocinadores_atualizados', { bannerId: id, ativo: true });
            return res.json(ativado || banner);
          }
        } catch (eMp) { }
      }
    }

    return res.json(banner);
  } catch (err) {
    return res.status(500).json({ erro: 'Erro ao verificar status do banner.' });
  }
});

app.post('/api/patrocinadores/:id/interacao', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const tipo = req.body?.tipo === 'clique' ? 'clique' : 'view';
    if (tipo === 'clique') {
      await sql`UPDATE patrocinadores_banners SET cliques = COALESCE(cliques, 0) + 1 WHERE id = ${id};`;
    } else {
      await sql`UPDATE patrocinadores_banners SET visualizacoes = COALESCE(visualizacoes, 0) + 1 WHERE id = ${id};`;
    }
    res.json({ sucesso: true });
  } catch (err) {
    res.json({ sucesso: false });
  }
});

app.get('/api/patrocinadores/admin', autenticarAdminLocal, async (req, res) => {
  try {
    const lista = await sql`
      SELECT * FROM patrocinadores_banners
      ORDER BY ativo DESC, prioridade DESC, id DESC;
    `;
    res.json(lista);
  } catch (err) {
    res.status(500).json({ erro: 'Falha ao listar patrocinadores no painel.' });
  }
});

app.post('/api/patrocinadores/admin', autenticarAdminLocal, async (req, res) => {
  try {
    const {
      nome_empresa,
      titulo_oferta,
      categoria = 'destaque',
      descricao = '',
      cupom_codigo = '',
      whatsapp_link = '',
      imagem_base64,
      exibir_popup = true,
      prioridade = 1
    } = req.body || {};

    if (!nome_empresa || !titulo_oferta || !imagem_base64) {
      return res.status(400).json({ erro: 'Envie o nome da empresa, título e a imagem do banner da galeria.' });
    }

    const [novo] = await sql`
      INSERT INTO patrocinadores_banners (
        nome_empresa, titulo_oferta, categoria, descricao, cupom_codigo,
        whatsapp_link, imagem_base64, exibir_popup, prioridade, ativo
      ) VALUES (
        ${String(nome_empresa).trim()},
        ${String(titulo_oferta).trim()},
        ${String(categoria).trim()},
        ${String(descricao).trim()},
        ${String(cupom_codigo).trim().toUpperCase()},
        ${String(whatsapp_link).trim()},
        ${imagem_base64},
        ${Boolean(exibir_popup)},
        ${Number(prioridade) || 1},
        TRUE
      )
      RETURNING *;
    `;

    io.emit('patrocinadores_atualizados');
    res.status(201).json(novo);
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao publicar banner do patrocinador.' });
  }
});

app.put('/api/patrocinadores/admin/:id/toggle-ativo', autenticarAdminLocal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [atualizado] = await sql`
      UPDATE patrocinadores_banners
      SET ativo = NOT ativo
      WHERE id = ${id}
      RETURNING id, ativo;
    `;
    io.emit('patrocinadores_atualizados');
    res.json(atualizado);
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao alterar status do banner.' });
  }
});

app.put('/api/patrocinadores/admin/:id/toggle-popup', autenticarAdminLocal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [atualizado] = await sql`
      UPDATE patrocinadores_banners
      SET exibir_popup = NOT exibir_popup
      WHERE id = ${id}
      RETURNING id, exibir_popup;
    `;
    io.emit('patrocinadores_atualizados');
    res.json(atualizado);
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao alterar destaque no Pop-up.' });
  }
});

app.delete('/api/patrocinadores/admin/:id', autenticarAdminLocal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await sql`DELETE FROM patrocinadores_banners WHERE id = ${id};`;
    io.emit('patrocinadores_atualizados');
    res.json({ sucesso: true });
  } catch (err) {
    res.status(500).json({ erro: 'Erro ao remover patrocinador.' });
  }
});

// ============================================================================
// REGISTO DE ROTAS MODULARES (SEM DIVISÃO DE SÓCIOS)
// ============================================================================
app.use([
  '/api/auth/login', '/api/auth/login-motorista', '/api/usuarios/login', '/api/usuarios/login-motorista',
  '/api/auth/esqueci-senha', '/api/auth/redefinir-senha', '/api/usuarios/esqueci-senha', '/api/usuarios/redefinir-senha',
  '/api/auth/excluir-conta', '/api/usuarios/excluir-conta'
], limitarLogin);

app.use([
  '/api/auth/cadastro', '/api/auth/registo', '/api/usuarios/cadastro', '/api/usuarios/registo',
  '/api/auth/enviar-codigo', '/api/auth/verificar-codigo', '/api/usuarios/enviar-codigo', '/api/usuarios/verificar-codigo'
], limitarCadastro);
app.use('/api/auth', authRoutes);
app.use('/api/usuarios', authRoutes); // nome antigo: aponta para as mesmas rotas seguras
// Split Mercado Pago: trava "ficar online" sem a conta conectada (só com MP_SPLIT_OBRIGATORIO=true)
app.put(['/api/pedidos/motoristas/meu-status-online', '/api/motoristas/status-online', '/api/motoristas-regras/status-online'], exigirMercadoPagoParaFicarOnline);
app.use('/api/mp-oauth', mpOauthRoutes);
app.use('/api/pedidos', pedidosRouter(io));
app.use('/api/admin', typeof adminRoutes === 'function' ? adminRoutes(io) : adminRoutes);
app.use('/api/carteira', carteiraRoutes);
app.use('/api/dinamica', dinamicaRoutes);
app.use('/api/motoristas', motoristaRoutes);
app.use('/api/motoristas-regras', motoristaRoutes);
app.use('/api/marketplace', marketplaceRouter);
app.use('/api/push', pushRoutes);
app.use('/api/indicacoes', indicacoesRoutes);
app.use('/api/suporte', suporteRouter);

// IA temporariamente pausada para estabilização do lançamento
app.all('/api/ia{/*path}', (req, res) => {
  res.status(503).json({
    ativo: false,
    erro: 'Assistente de IA temporariamente pausado para estabilização do aplicativo.'
  });
});

iniciarDespachanteAgendamentos(io);

if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

app.use(async (err, req, res, next) => {
  console.error('Erro interno do servidor:', err);
  if (process.env.SENTRY_DSN) {
    Sentry.captureException(err);
  }
  try {
    await sql`
      INSERT INTO logs_erros_sistema (origem, rota, mensagem, stack)
      VALUES ('backend', ${String(req.originalUrl || '').slice(0, 140)}, ${String(err.message || 'Erro desconhecido').slice(0, 500)}, ${String(err.stack || '').slice(0, 2000)});
    `;
  } catch (eLog) { }

  const status = err.status || 500;
  res.status(status).json({
    erro: true,
    mensagem: status >= 500 ? 'Erro interno no servidor' : err.message
  });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
  if (process.env.SENTRY_DSN) Sentry.captureException(reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  if (process.env.SENTRY_DSN) Sentry.captureException(err);
});

server.listen(port, () => {
  console.log(`Servidor HUBy ativo na porta ${port}`);
});