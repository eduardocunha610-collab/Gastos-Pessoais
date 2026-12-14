// Envia lembretes de contas pelo Telegram. Executado pelo GitHub Actions (disparado pelo cron-job.org).
// - Entra no Supabase como o usuário de serviço "notificador" (somente leitura da tabela contas).
// - Considera TODAS as contas não pagas com vencimento até hoje (qualquer mês ou ano).
// - Se qualquer etapa falhar, NÃO envia nada e termina com erro (falha ≠ "sem contas").
// Segredos (GitHub > Settings > Secrets): SUPABASE_URL, SUPABASE_ANON_KEY, NOTIFICADOR_EMAIL,
// NOTIFICADOR_SENHA, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_IDS (separados por vírgula).

const SUPABASE_URL       = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY  = process.env.SUPABASE_ANON_KEY;
const NOTIFICADOR_EMAIL  = process.env.NOTIFICADOR_EMAIL;
const NOTIFICADOR_SENHA  = process.env.NOTIFICADOR_SENHA;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_IDS = (process.env.TELEGRAM_CHAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);

function falhar(msg) { console.error('❌ ' + msg); process.exit(1); }

for (const [nome, valor] of Object.entries({ SUPABASE_URL, SUPABASE_ANON_KEY, NOTIFICADOR_EMAIL, NOTIFICADOR_SENHA, TELEGRAM_BOT_TOKEN })) {
  if (!valor) falhar(`Variável ausente: ${nome}. Verifique os Secrets do repositório.`);
}
if (CHAT_IDS.length === 0) falhar('Variável ausente: TELEGRAM_CHAT_IDS (lista separada por vírgula).');

// ---------- Datas e valores (fuso de Brasília) ----------
function hojeBrasil() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function diasEntre(ini, fim) {
  const a = ini.split('-').map(Number), b = fim.split('-').map(Number);
  return Math.round((Date.UTC(b[0], b[1] - 1, b[2]) - Date.UTC(a[0], a[1] - 1, a[2])) / 86400000);
}
function centavos(v) { return Math.round((Number(v) || 0) * 100); }
function brl(cent) {
  const neg = cent < 0; cent = Math.abs(cent);
  const reais = String(Math.floor(cent / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (neg ? '-' : '') + 'R$ ' + reais + ',' + String(cent % 100).padStart(2, '0');
}
function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
const MESES = ['JANEIRO','FEVEREIRO','MARÇO','ABRIL','MAIO','JUNHO','JULHO','AGOSTO','SETEMBRO','OUTUBRO','NOVEMBRO','DEZEMBRO'];

// ---------- Supabase (somente leitura) ----------
async function entrarComoNotificador() {
  const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: NOTIFICADOR_EMAIL, password: NOTIFICADOR_SENHA })
  });
  if (!resp.ok) throw new Error(`Falha no login do notificador (HTTP ${resp.status}). Confira NOTIFICADOR_EMAIL e NOTIFICADOR_SENHA.`);
  const dados = await resp.json();
  if (!dados.access_token) throw new Error('Login do notificador sem token de acesso.');
  return dados.access_token;
}

async function buscarContasAteHoje(token, hoje) {
  const PAGINA = 1000, todas = [], vistos = new Set();
  let offset = 0;
  while (true) {
    const url = `${SUPABASE_URL}/rest/v1/contas?select=id,nome,valor,status,vencimento&vencimento=lte.${hoje}` +
                `&order=vencimento.asc,id.asc&limit=${PAGINA}&offset=${offset}`;
    const resp = await fetch(url, { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` } });
    if (!resp.ok) throw new Error(`Erro ao consultar contas (HTTP ${resp.status}).`);
    const lote = await resp.json();
    if (!Array.isArray(lote)) throw new Error('Resposta inesperada ao consultar contas.');
    if (lote.length === 0) break;
    for (const c of lote) if (!vistos.has(c.id)) { vistos.add(c.id); todas.push(c); }
    offset += lote.length;
  }
  return todas;
}

// ---------- Mensagem ----------
function montarMensagens(todas, hoje, limite = 3800) {
  const pend  = todas.filter(c => c.vencimento && c.vencimento <= hoje && c.status !== 'Pago');
  const venceHoje = pend.filter(c => c.vencimento === hoje);
  const atrasadas = pend.filter(c => c.vencimento < hoje);
  if (!venceHoje.length && !atrasadas.length) return { msgs: [], venceHoje, atrasadas };

  const linha = c => `• ${esc(c.nome)}${Number(c.valor) ? ' — ' + brl(centavos(c.valor)) : ''}`;
  const blocos = [{ titulo: '💰 <b>Gastos Pessoais — Aviso de Contas</b>', linhas: [] }];
  if (venceHoje.length) {
    blocos.push({ titulo: `📅 <b>VENCEM HOJE — ${hoje.split('-').reverse().join('/')}</b>`, linhas: venceHoje.map(linha) });
  }
  const grupos = {};
  atrasadas.forEach(c => { (grupos[c.vencimento.slice(0, 7)] = grupos[c.vencimento.slice(0, 7)] || []).push(c); });
  Object.keys(grupos).sort().reverse().forEach(ym => {
    const [y, m] = ym.split('-');
    const itens = grupos[ym].sort((a, b) => a.vencimento.localeCompare(b.vencimento) || String(a.id).localeCompare(String(b.id)));
    blocos.push({
      titulo: `🔴 <b>VENCIDAS — ${MESES[+m - 1]}/${y}</b>`,
      linhas: itens.map(c => { const d = diasEntre(c.vencimento, hoje); return `${linha(c)} (${d} ${d === 1 ? 'dia' : 'dias'} de atraso)`; })
    });
  });

  const totVenc = atrasadas.reduce((s, c) => s + centavos(c.valor), 0);
  const totHoje = venceHoje.reduce((s, c) => s + centavos(c.valor), 0);
  const sep = '━━━━━━━━━━━━━━━━━━';
  const resumo = [sep, '', '📊 <b>RESUMO FINANCEIRO</b>', '',
    `🔴 Total vencido: ${brl(totVenc)}`, '',
    `📅 Total vencendo hoje: ${brl(totHoje)}`, '',
    `💰 <b>Total pendente até hoje: ${brl(totVenc + totHoje)}</b>`, '', sep].join('\n');

  // divide em várias mensagens (limite do Telegram: 4096) sem omitir nenhuma conta
  const msgs = []; let atual = '';
  const add = t => {
    if (atual && (atual + '\n\n' + t).length > limite) { msgs.push(atual); atual = ''; }
    atual = atual ? atual + '\n\n' + t : t;
  };
  blocos.forEach(b => {
    if (!b.linhas.length) { add(b.titulo); return; }
    let parte = [], tam = b.titulo.length, cont = false;
    const fecha = () => add((cont ? b.titulo + ' <i>(continuação)</i>' : b.titulo) + '\n\n' + parte.join('\n\n'));
    b.linhas.forEach(l => {
      if (parte.length && tam + l.length + 2 > limite - 200) { fecha(); parte = []; tam = b.titulo.length + 20; cont = true; }
      parte.push(l); tam += l.length + 2;
    });
    fecha();
  });
  add(resumo);
  if (atual) msgs.push(atual);
  return { msgs, venceHoje, atrasadas };
}

// ---------- Telegram ----------
async function enviarTelegram(chatId, texto) {
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    let resp, corpo = {};
    try {
      resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML', disable_web_page_preview: true })
      });
      corpo = await resp.json().catch(() => ({}));
      if (resp.ok && corpo.ok) return true;
    } catch (e) { /* erro de rede: tenta de novo */ }
    const espera = resp && resp.status === 429 && corpo.parameters && corpo.parameters.retry_after
      ? Math.min(corpo.parameters.retry_after, 30) * 1000 : 1500 * tentativa;
    if (resp && resp.status >= 400 && resp.status < 500 && resp.status !== 429) break; // erro definitivo
    if (tentativa < 3) await new Promise(r => setTimeout(r, espera));
  }
  return false;
}

async function main() {
  const hoje = hojeBrasil();
  console.log('🔍 Verificando contas...');
  const token = await entrarComoNotificador();
  const todas = await buscarContasAteHoje(token, hoje);   // qualquer falha aqui encerra com erro, sem enviar nada
  const { msgs, venceHoje, atrasadas } = montarMensagens(todas, hoje);
  console.log(`Vencem hoje: ${venceHoje.length} | Vencidas: ${atrasadas.length}`);
  if (!msgs.length) { console.log('✅ Nenhuma conta pendente. Nada a enviar.'); return; }

  let falhas = 0;
  for (let i = 0; i < CHAT_IDS.length; i++) {
    for (const m of msgs) {
      if (await enviarTelegram(CHAT_IDS[i], m)) console.log(`✅ Mensagem enviada ao destinatário ${i + 1}/${CHAT_IDS.length}`);
      else { falhas++; console.error(`❌ Falha ao enviar ao destinatário ${i + 1}/${CHAT_IDS.length}`); }
    }
  }
  if (falhas) falhar(`${falhas} envio(s) falharam.`);
  console.log('✅ Lembretes enviados com sucesso!');
}

main().catch(err => falhar(err.message || String(err)));
