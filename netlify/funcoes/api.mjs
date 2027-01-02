// =======================================================
// API da página escrever.html (roda na Netlify).
//
// Quem recebe o site digita um PIN; esta função confere o
// PIN e publica no GitHub usando um token que fica só aqui
// no servidor (variável GITHUB_TOKEN), nunca no celular.
//
// Variáveis de ambiente na Netlify:
//   PIN           convite de quem recebe -> publica como 'voce' (💗)
//   PIN_EU        convite do dono do site -> publica como 'eu' (💙)
// No 1º acesso cada um cria o próprio PIN (guardado como hash no
// Netlify Blobs, chave "pins"); aí o convite deixa de valer.
// Para voltar ao convite (PIN esquecido): apagar a chave "pins".
//   GITHUB_TOKEN  token fine-grained, só Mensagem_amor, Contents: Read and write
//   REPO          opcional (padrão Projetos-Claufer/Mensagem_amor)
//   BRANCH        opcional (padrão main)
//
// Acessos: o site chama /api/visita (sem PIN) ao abrir a página, as rapidinhas
// ou uma carta. Fica no Blobs (chaves "visitas" e "aparelhos-donos") e só o
// dono (PIN 'eu') vê em /api/acessos, na aba 🔑 do escrever.html.
// =======================================================
import { getStore } from '@netlify/blobs';
import { createHash, timingSafeEqual } from 'node:crypto';

const REPO   = process.env.REPO   || 'Projetos-Claufer/Mensagem_amor';
const BRANCH = process.env.BRANCH || 'main';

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
    'Access-Control-Allow-Headers': 'Content-Type, X-PIN, X-Aparelho',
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
const CONVITE = { eu: 'PIN_EU', voce: 'PIN' };

const lerPins = async store => (await store.get('pins', { type: 'json' })) || {};

// Hash esperado de cada um: o PIN escolhido ou, se ainda não escolheu, o convite
function esperado(pins, autor) {
  if (pins[autor]) return Buffer.from(pins[autor], 'hex');
  const convite = process.env[CONVITE[autor]];
  return convite ? hash(convite) : null;
}

// Devolve quem está publicando pelo PIN, ou null se o PIN estiver errado
function quemE(pin, pins) {
  if (!pin) return null;
  const h = hash(pin);
  for (const autor of ['eu', 'voce']) {
    const e = esperado(pins, autor);
    if (e && timingSafeEqual(h, e)) return autor;
  }
  return null;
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
async function rapidinha(req, autor) {
  const corpo = await lerJson(req);
  const t = texto(corpo.texto, 3000, 'texto');
  const foto = decodificarFoto(corpo.foto);
  if (!t && !foto) throw new Erro(400, 'escreva um texto ou escolha uma foto');

  const item = { data: agora(), autor };
  if (t) item.texto = t;
  if (foto) {
    item.imagem = `fotos/${carimbo()}-v.jpg`;
    await enviarArquivo(item.imagem, foto, 'Adiciona foto de rapidinha (escrever)');
  }
  await alterarConteudo(c => c.pensamentos.push(item), 'Nova rapidinha (escrever)');
  return { ok: true, data: item.data };
}

async function carta(req, autor) {
  const corpo = await lerJson(req);
  const nome = texto(corpo.nome, 60, 'nome');
  const t = texto(corpo.texto, 20000, 'texto');
  const foto = decodificarFoto(corpo.foto);
  const musica = typeof corpo.musica === 'string' ? corpo.musica : '';
  if (!nome) throw new Erro(400, 'dê um nome para a carta');
  if (!t && !foto) throw new Erro(400, 'escreva um texto ou escolha uma foto');

  const nova = { nome, autor };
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
  return { ok: true, nome };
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

async function musicaFim(req, store, autor) {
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
      c.autores_musicas = { ...(c.autores_musicas || {}), [path]: autor };
    }, `Playlist (escrever): ${path}`);
    return { ok: true, path };
  } finally {
    for (let n = 0; n < partes; n++) await store.delete(`partes/${id}/${n}`).catch(() => {});
  }
}

// Apaga um item, só se foi a mesma pessoa que publicou
// (itens antigos sem autor são do dono do site)
async function apagar(req, autor) {
  const { tipo, chave } = await lerJson(req);
  if (!['pensamentos', 'cartas', 'playlist'].includes(tipo) || typeof chave !== 'string' || !chave) throw new Erro(400, 'pedido inválido');
  let achou = false;
  await alterarConteudo(c => {
    const autores = c.autores_musicas || {};
    const ehMeu = {
      pensamentos: x => x.data === chave && (x.autor || 'eu') === autor,
      cartas:      x => x.nome === chave && (x.autor || 'eu') === autor,
      playlist:    x => x === chave && (autores[x] || 'eu') === autor
    }[tipo];
    const antes = c[tipo].length;
    c[tipo] = c[tipo].filter(x => !ehMeu(x));
    achou = c[tipo].length < antes;
    if (!achou) throw new Erro(404, 'não encontrei esse item entre os seus');
    if (tipo === 'playlist' && c.autores_musicas) delete c.autores_musicas[chave];
  }, `Remove item de ${tipo} (escrever)`);
  return { ok: true };
}

async function trocarPin(req, store, autor, pins) {
  const { novo } = await lerJson(req);
  if (typeof novo !== 'string' || !/^\d{6,10}$/.test(novo)) throw new Erro(400, 'o PIN precisa ter de 6 a 10 números');
  const outro = autor === 'eu' ? 'voce' : 'eu';
  const e = esperado(pins, outro);
  if (e && timingSafeEqual(hash(novo), e)) throw new Erro(400, 'escolha outro PIN');
  if (Object.values(CONVITE).some(v => process.env[v] === novo)) throw new Erro(400, 'não use o código de convite, escolha outro PIN');
  await store.setJSON('pins', { ...pins, [autor]: hash(novo).toString('hex') });
  return { ok: true };
}

async function verificar(req, store, autor, pins) {
  const r = await gh(`conteudo.json?ref=${BRANCH}`);
  if (r.status === 401) throw new Erro(502, 'o token do GitHub no servidor é inválido ou expirou');
  if (!r.ok) throw new Erro(502, `o servidor não tem acesso ao repositório (HTTP ${r.status})`);
  await marcarAparelho(store, req.headers.get('x-aparelho'), autor);
  return { ok: true, autor, provisorio: !pins[autor] };
}

// ───────────── Acessos (só o dono do site vê) ─────────────
// Cada aparelho tem um código aleatório guardado no navegador (love_aparelho).
// Aparelhos onde alguém entrou com PIN ficam marcados como 'eu' ou 'voce';
// os do dono não aparecem na lista de acessos.
const MAX_APARELHOS = 100;
const MAX_EVENTOS = 30;
const idValido = id => typeof id === 'string' && /^[a-z0-9-]{8,40}$/.test(id);

async function marcarAparelho(store, id, autor) {
  if (!idValido(id)) return;
  const donos = (await store.get('aparelhos-donos', { type: 'json' })) || {};
  if (donos[id] === autor) return;
  await store.setJSON('aparelhos-donos', { ...donos, [id]: autor });
}

function descreverAparelho(ua = '') {
  const so = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'aparelho';
  const nav = /Instagram/.test(ua) ? 'Instagram' : /WhatsApp/.test(ua) ? 'WhatsApp' : /FBAN|FBAV/.test(ua) ? 'Facebook'
    : /EdgA?\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung' : /CriOS|Chrome\//.test(ua) ? 'Chrome'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : '';
  return nav ? `${so} · ${nav}` : so;
}

// Chamado pelo site (sem PIN) quando alguém abre a página, as rapidinhas ou uma carta
async function visita(req, store, context) {
  let corpo;
  try { corpo = JSON.parse(await req.text()); } catch { return; }
  const { id, evento } = corpo || {};
  if (!idValido(id) || !['abriu', 'rapidinhas', 'carta'].includes(evento)) return;
  const detalhe = typeof corpo.detalhe === 'string' ? corpo.detalhe.slice(0, 60) : '';

  const visitas = (await store.get('visitas', { type: 'json' })) || {};
  const geo = context.geo || {};
  const local = [geo.city, geo.subdivision?.code, geo.country?.code].filter(Boolean).join(', ');
  const quando = agora();
  const a = visitas[id] ||= { primeira: quando, vezes: 0, eventos: [] };
  a.ultima = quando;
  a.aparelho = descreverAparelho(req.headers.get('user-agent') || '');
  if (local) a.local = local;
  if (evento === 'abriu') a.vezes++;
  a.eventos.push({ quando, evento, ...(detalhe && { detalhe }) });
  a.eventos = a.eventos.slice(-MAX_EVENTOS);

  // Guarda só os aparelhos mais recentes
  const ids = Object.keys(visitas);
  if (ids.length > MAX_APARELHOS) {
    ids.sort((x, y) => visitas[x].ultima.localeCompare(visitas[y].ultima))
      .slice(0, ids.length - MAX_APARELHOS).forEach(x => delete visitas[x]);
  }
  await store.setJSON('visitas', visitas);
}

async function acessos(store) {
  const visitas = (await store.get('visitas', { type: 'json' })) || {};
  const donos = (await store.get('aparelhos-donos', { type: 'json' })) || {};
  const lista = Object.entries(visitas)
    .filter(([id]) => donos[id] !== 'eu')
    .map(([id, v]) => ({ id, ...v, dela: donos[id] === 'voce' }))
    .sort((x, y) => y.ultima.localeCompare(x.ultima));
  return { ok: true, acessos: lista };
}

// "Fui eu": marca um aparelho da lista como do dono, e ele some dos acessos
async function fuiEu(req, store) {
  const { id } = await lerJson(req);
  if (!idValido(id)) throw new Erro(400, 'pedido inválido');
  await marcarAparelho(store, id, 'eu');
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
    // Registro de visita: não precisa de PIN e não responde nada
    if (rota === 'visita') {
      await visita(req, store, context).catch(e => console.error(e));
      return new Response(null, { status: 204, headers: cors(req) });
    }

    const falhas = await lerFalhas(store);
    if ((falhas.ips[ip] || 0) >= MAX_FALHAS_IP || falhas.total >= MAX_FALHAS_TOTAL) {
      return responder(req, 429, { erro: 'muitas tentativas com PIN errado, tente de novo em 1 hora' });
    }
    const pins = await lerPins(store);
    const autor = quemE(req.headers.get('x-pin'), pins);
    if (!autor) {
      await registrarFalha(store, falhas, ip);
      return responder(req, 401, { erro: 'PIN incorreto' });
    }

    let resultado;
    switch (rota) {
      case 'verificar':     resultado = await verificar(req, store, autor, pins); break;
      case 'acessos':
        if (autor !== 'eu') return responder(req, 403, { erro: 'só o dono do site vê os acessos' });
        resultado = await acessos(store); break;
      case 'fui-eu':
        if (autor !== 'eu') return responder(req, 403, { erro: 'só o dono do site vê os acessos' });
        resultado = await fuiEu(req, store); break;
      case 'trocar-pin':    resultado = await trocarPin(req, store, autor, pins); break;
      case 'rapidinha':     resultado = await rapidinha(req, autor); break;
      case 'carta':         resultado = await carta(req, autor); break;
      case 'musica/parte':  resultado = await musicaParte(req, store); break;
      case 'musica/fim':    resultado = await musicaFim(req, store, autor); break;
      case 'apagar':        resultado = await apagar(req, autor); break;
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
