// =======================================================
// API da página escrever.html (roda na Netlify).
//
// Quem recebe o site digita um PIN; esta função confere o
// PIN e publica no GitHub usando um token que fica só aqui
// no servidor (variável GITHUB_TOKEN), nunca no celular.
//
// Variáveis de ambiente na Netlify:
//   PIN           código de quem recebe (obrigatório)
//   GITHUB_TOKEN  token fine-grained, só Mensagem_amor, Contents: Read and write
//   REPO          opcional (padrão Projetos-Claufer/Mensagem_amor)
//   BRANCH        opcional (padrão main)
// =======================================================
import { getStore } from '@netlify/blobs';
import { createHash, timingSafeEqual } from 'node:crypto';

const REPO   = process.env.REPO   || 'Projetos-Claufer/Mensagem_amor';
const BRANCH = process.env.BRANCH || 'main';
const AUTOR  = 'voce'; // marca tudo que vem desta página

const ORIGENS = ['https://projetos-claufer.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000'];

const MB = 1024 * 1024;
const MAX_FOTO = 4 * MB;
const MAX_PARTE = 4 * MB;
const MAX_MUSICA = 15 * MB;
const MAX_PARTES = Math.ceil(MAX_MUSICA / MAX_PARTE);

const MAX_FALHAS_IP = 10;     // PIN errado por IP, por hora
const MAX_FALHAS_TOTAL = 100; // PIN errado no total, por hora

class Erro extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

// ───────────── Respostas / CORS ─────────────
function cors(req) {
  const o = req.headers.get('origin');
  return {
    'Access-Control-Allow-Origin': ORIGENS.includes(o) ? o : ORIGENS[0],
    'Access-Control-Allow-Headers': 'Content-Type, X-PIN',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
const responder = (req, status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { ...cors(req), 'Content-Type': 'application/json; charset=utf-8' }
});

// ───────────── PIN e limite de tentativas ─────────────
const hash = s => createHash('sha256').update(String(s)).digest();
function pinCorreto(pin) {
  const esperado = process.env.PIN;
  if (!esperado || !pin) return false;
  return timingSafeEqual(hash(pin), hash(esperado));
}

const chaveFalhas = () => 'falhas-' + new Date().toISOString().slice(0, 13); // uma por hora

async function lerFalhas(store) {
  return (await store.get(chaveFalhas(), { type: 'json' })) || { total: 0, ips: {} };
}
async function registrarFalha(store, falhas, ip) {
  falhas.total++;
  falhas.ips[ip] = (falhas.ips[ip] || 0) + 1;
  await store.setJSON(chaveFalhas(), falhas);
}

// ───────────── GitHub ─────────────
async function gh(path, opts = {}) {
  if (!process.env.GITHUB_TOKEN) throw new Erro(500, 'o servidor ainda não tem o token do GitHub configurado');
  return fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    ...opts,
    cache: 'no-store',
    headers: {
      'Authorization': 'Bearer ' + process.env.GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'mensagem-amor-api'
    }
  });
}

async function existe(path) {
  const r = await gh(`${path}?ref=${BRANCH}`);
  return r.status === 200;
}

async function enviarArquivo(path, bytes, mensagem) {
  const r = await gh(path, {
    method: 'PUT',
    body: JSON.stringify({ message: mensagem, content: Buffer.from(bytes).toString('base64'), branch: BRANCH })
  });
  if (!r.ok) throw new Erro(502, `o GitHub recusou o arquivo (HTTP ${r.status})`);
}

// Lê conteudo.json, aplica a alteração e salva (tenta de novo se alguém salvou junto)
async function alterarConteudo(alterar, mensagem) {
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const r = await gh(`conteudo.json?ref=${BRANCH}`);
    if (r.status === 401) throw new Erro(502, 'o token do GitHub no servidor é inválido ou expirou');
    if (!r.ok) throw new Erro(502, `não consegui ler o conteúdo (HTTP ${r.status})`);
    const j = await r.json();
    const conteudo = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
    conteudo.cartas ||= []; conteudo.pensamentos ||= []; conteudo.playlist ||= [];
    alterar(conteudo);
    const p = await gh('conteudo.json', {
      method: 'PUT',
      body: JSON.stringify({
        message: mensagem,
        content: Buffer.from(JSON.stringify(conteudo, null, 2) + '\n').toString('base64'),
        branch: BRANCH,
        sha: j.sha
      })
    });
    if (p.ok) return;
    if (p.status !== 409 && p.status !== 422) throw new Erro(502, `não consegui salvar (HTTP ${p.status})`);
  }
  throw new Erro(503, 'o conteúdo estava sendo alterado ao mesmo tempo, tente de novo');
}

// ───────────── Utilidades ─────────────
// Horário de Brasília no mesmo formato do painel: 2026-12-27T16:09:00
function agora() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).format(new Date()).replace(' ', 'T');
}
const carimbo = () => agora().replace(/\D/g, '').slice(0, 14);
const slug = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\.[^.]+$/, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'arquivo';

function texto(valor, max, campo) {
  const t = typeof valor === 'string' ? valor.trim() : '';
  if (t.length > max) throw new Erro(400, `${campo} muito grande (máximo ${max} caracteres)`);
  return t;
}

function decodificarFoto(b64) {
  if (!b64) return null;
  if (typeof b64 !== 'string') throw new Erro(400, 'foto inválida');
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length > MAX_FOTO) throw new Erro(413, 'foto grande demais');
  if (bytes[0] !== 0xFF || bytes[1] !== 0xD8 || bytes[2] !== 0xFF) throw new Erro(400, 'a foto precisa ser JPEG');
  return bytes;
}

async function lerJson(req) {
  try { return await req.json(); } catch { throw new Erro(400, 'pedido inválido'); }
}

// ───────────── Rotas ─────────────
async function rapidinha(req) {
  const corpo = await lerJson(req);
  const t = texto(corpo.texto, 3000, 'texto');
  const foto = decodificarFoto(corpo.foto);
  if (!t && !foto) throw new Erro(400, 'escreva um texto ou escolha uma foto');

  const item = { data: agora(), autor: AUTOR };
  if (t) item.texto = t;
  if (foto) {
    item.imagem = `fotos/${carimbo()}-v.jpg`;
    await enviarArquivo(item.imagem, foto, 'Adiciona foto de rapidinha (escrever)');
  }
  await alterarConteudo(c => c.pensamentos.push(item), 'Nova rapidinha (escrever)');
  return { ok: true };
}

async function carta(req) {
  const corpo = await lerJson(req);
  const nome = texto(corpo.nome, 60, 'nome');
  const t = texto(corpo.texto, 20000, 'texto');
  const foto = decodificarFoto(corpo.foto);
  const musica = typeof corpo.musica === 'string' ? corpo.musica : '';
  if (!nome) throw new Erro(400, 'dê um nome para a carta');
  if (!t && !foto) throw new Erro(400, 'escreva um texto ou escolha uma foto');

  const nova = { nome, autor: AUTOR };
  if (foto) {
    nova.imagem = `fotos/${carimbo()}-${slug(nome)}.jpg`;
    await enviarArquivo(nova.imagem, foto, 'Adiciona foto de carta (escrever)');
  } else {
    nova.texto = t;
  }
  await alterarConteudo(c => {
    if (musica && c.playlist.includes(musica)) nova.musica = musica; // só aceita música que já existe
    c.cartas.push(nova);
  }, `Nova carta (escrever): ${nome}`);
  return { ok: true };
}

// Música chega em partes de até 4 MB (limite de tamanho por pedido da Netlify)
async function musicaParte(req, store) {
  const u = new URL(req.url);
  const id = u.searchParams.get('id') || '';
  const n = Number(u.searchParams.get('n'));
  if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isInteger(n) || n < 0 || n >= MAX_PARTES) throw new Erro(400, 'parte inválida');
  const bytes = await req.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > MAX_PARTE) throw new Erro(413, 'parte grande demais');
  await store.set(`partes/${id}/${n}`, bytes);
  return { ok: true };
}

async function musicaFim(req, store) {
  const corpo = await lerJson(req);
  const id = String(corpo.id || '');
  const partes = Number(corpo.partes);
  if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isInteger(partes) || partes < 1 || partes > MAX_PARTES) throw new Erro(400, 'envio inválido');

  try {
    const pedacos = [];
    for (let n = 0; n < partes; n++) {
      const b = await store.get(`partes/${id}/${n}`, { type: 'arrayBuffer' });
      if (!b) throw new Erro(400, 'faltou uma parte da música, envie de novo');
      pedacos.push(Buffer.from(b));
    }
    const arquivo = Buffer.concat(pedacos);
    if (arquivo.length > MAX_MUSICA) throw new Erro(413, 'música acima de 15 MB');
    const ehMp3 = arquivo.subarray(0, 3).toString('latin1') === 'ID3' || (arquivo[0] === 0xFF && (arquivo[1] & 0xE0) === 0xE0);
    if (!ehMp3) throw new Erro(400, 'o arquivo não parece ser um MP3');

    let path = `musicas/${slug(corpo.nome)}.mp3`;
    if (await existe(path)) path = `musicas/${slug(corpo.nome)}-${carimbo()}.mp3`;
    await enviarArquivo(path, arquivo, `Adiciona música ${path} (escrever)`);
    await alterarConteudo(c => {
      c.playlist.push(path);
      c.autores_musicas = { ...(c.autores_musicas || {}), [path]: AUTOR };
    }, `Playlist (escrever): ${path}`);
    return { ok: true, path };
  } finally {
    for (let n = 0; n < partes; n++) await store.delete(`partes/${id}/${n}`).catch(() => {});
  }
}

async function verificar() {
  const r = await gh(`conteudo.json?ref=${BRANCH}`);
  if (r.status === 401) throw new Erro(502, 'o token do GitHub no servidor é inválido ou expirou');
  if (!r.ok) throw new Erro(502, `o servidor não tem acesso ao repositório (HTTP ${r.status})`);
  return { ok: true };
}

// ───────────── Entrada ─────────────
export default async (req, context) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return responder(req, 405, { erro: 'use POST' });

  const rota = new URL(req.url).pathname.replace(/^\/api\/?/, '');
  const store = getStore({ name: 'escrever', consistency: 'strong' });
  const ip = context.ip || 'desconhecido';

  try {
    const falhas = await lerFalhas(store);
    if ((falhas.ips[ip] || 0) >= MAX_FALHAS_IP || falhas.total >= MAX_FALHAS_TOTAL) {
      return responder(req, 429, { erro: 'muitas tentativas com PIN errado, tente de novo em 1 hora' });
    }
    if (!pinCorreto(req.headers.get('x-pin'))) {
      await registrarFalha(store, falhas, ip);
      return responder(req, 401, { erro: 'PIN incorreto' });
    }

    let resultado;
    switch (rota) {
      case 'verificar':     resultado = await verificar(); break;
      case 'rapidinha':     resultado = await rapidinha(req); break;
      case 'carta':         resultado = await carta(req); break;
      case 'musica/parte':  resultado = await musicaParte(req, store); break;
      case 'musica/fim':    resultado = await musicaFim(req, store); break;
      default: return responder(req, 404, { erro: 'rota desconhecida' });
    }
    return responder(req, 200, resultado);
  } catch (e) {
    if (e instanceof Erro) return responder(req, e.status, { erro: e.message });
    console.error(e);
    return responder(req, 500, { erro: 'erro inesperado no servidor' });
  }
};

export const config = { path: '/api/*' };
