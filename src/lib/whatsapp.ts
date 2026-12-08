// Partes do WhatsApp que não dependem da internet (dá para testar sem a Meta).
// A rota /api/whatsapp usa estas funções para receber o recado, montar o lançamento e responder.

import { createHmac, timingSafeEqual } from "node:crypto";
import { ehBusca } from "./busca";
import { ehPedidoDeParcelas } from "./parcelas";
import { combinar, type Leitura } from "./comprovante";
import { dataCurta, NOME_FORMA, reais } from "./formato";
import type { TipoRelatorio } from "./relatorio";
import { sugerirCategorias } from "./sugestao";
import type { Cartao, Categoria, Conta, Dono, Lancamento, RegraCategoria } from "./tipos";

/** Confere se o recado veio mesmo da Meta (cabeçalho X-Hub-Signature-256). */
export function assinaturaValida(corpo: string, assinatura: string | null, segredo: string): boolean {
  if (!assinatura || !segredo) return false;
  const esperada = "sha256=" + createHmac("sha256", segredo).update(corpo, "utf8").digest("hex");
  const a = Buffer.from(assinatura);
  const b = Buffer.from(esperada);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Só dígitos; tira o 9 extra do celular brasileiro (o WhatsApp às vezes manda sem ele). */
export function numeroComparavel(numero: string): string {
  const d = numero.replace(/\D/g, "");
  return d.length === 13 && d.startsWith("55") && d[4] === "9" ? d.slice(0, 4) + d.slice(5) : d;
}

/** "5565999990000:diego, 5565988880000:jo" -> quem é cada número. */
export function lerPessoas(texto: string | undefined): Map<string, Exclude<Dono, "casa">> {
  const mapa = new Map<string, Exclude<Dono, "casa">>();
  for (const par of (texto ?? "").split(/[,;\n]/)) {
    const [numero, quem] = par.split(":").map((s) => s.trim().toLowerCase());
    if (numero && (quem === "diego" || quem === "jo")) mapa.set(numeroComparavel(numero), quem);
  }
  return mapa;
}

export function quemEnviou(numero: string, pessoas: Map<string, Exclude<Dono, "casa">>) {
  return pessoas.get(numeroComparavel(numero)) ?? null;
}

export type Recado =
  | { id: string; de: string; tipo: "texto"; texto: string }
  | { id: string; de: string; tipo: "arquivo"; midiaId: string; legenda: string }
  | { id: string; de: string; tipo: "audio"; midiaId: string }
  | { id: string; de: string; tipo: "botao"; resposta: "sim" | "nao" }
  | { id: string; de: string; tipo: "acao"; acao: string } // botão Corrigir/Desfazer ou item da lista de cartões e contas
  | { id: string; de: string; tipo: "relatorio"; qual: TipoRelatorio }
  | { id: string; de: string; tipo: "vencidas" }
  | { id: string; de: string; tipo: "busca"; texto: string }
  | { id: string; de: string; tipo: "parcelas"; texto: string }
  | { id: string; de: string; tipo: "baixa"; quais: number[] | "todas" }
  | { id: string; de: string; tipo: "outro" };

/** Tira os recados do pacote que a Meta manda (ignora avisos de entregue/lido). */
export function recadosDoPacote(pacote: unknown): Recado[] {
  const lista: Recado[] = [];
  const entradas = (pacote as { entry?: { changes?: { value?: { messages?: unknown[] } }[] }[] })?.entry ?? [];
  for (const e of entradas) {
    for (const ch of e.changes ?? []) {
      for (const m of (ch.value?.messages ?? []) as Record<string, any>[]) {
        const base = { id: String(m.id ?? ""), de: String(m.from ?? "") };
        if (!base.id || !base.de) continue;
        if (m.type === "text") lista.push(recadoDeTexto(base, String(m.text?.body ?? "")));
        else if (m.type === "interactive" && m.interactive?.type === "button_reply") {
          const id = String(m.interactive.button_reply?.id ?? "");
          if (id.includes(":")) lista.push({ ...base, tipo: "acao", acao: id });
          else lista.push({ ...base, tipo: "botao", resposta: id === "sim" ? "sim" : "nao" });
        } else if (m.type === "interactive" && m.interactive?.type === "list_reply")
          lista.push({ ...base, tipo: "acao", acao: String(m.interactive.list_reply?.id ?? "") });
        else if (m.type === "button" && String(m.button?.payload ?? "").startsWith("relatorio"))
          lista.push({ ...base, tipo: "relatorio", qual: String(m.button.payload).endsWith("fechamento") ? "fechamento" : "semanal" });
        else if (m.type === "button") lista.push({ ...base, tipo: "botao", resposta: ehSim(String(m.button?.text ?? "")) ? "sim" : "nao" });
        else if (m.type === "image" || m.type === "document")
          lista.push({ ...base, tipo: "arquivo", midiaId: String(m[m.type]?.id ?? ""), legenda: String(m[m.type]?.caption ?? "") });
        else if (m.type === "audio" && m.audio?.id) lista.push({ ...base, tipo: "audio", midiaId: String(m.audio.id) });
        else lista.push({ ...base, tipo: "outro" });
      }
    }
  }
  return lista;
}

/** Texto digitado (ou áudio já transcrito) -> o recado certo: baixa, vencidas, busca, relatório ou lançamento. */
export function recadoDeTexto(base: { id: string; de: string }, texto: string): Recado {
  const baixa = pedidoDeBaixa(texto);
  if (baixa) return { ...base, tipo: "baixa", quais: baixa };
  if (ehPedidoDeVencidas(texto)) return { ...base, tipo: "vencidas" };
  if (ehBusca(texto)) return { ...base, tipo: "busca", texto };
  if (ehPedidoDeParcelas(texto)) return { ...base, tipo: "parcelas", texto };
  const relatorio = pedidoDeRelatorio(texto);
  if (relatorio) return { ...base, tipo: "relatorio", qual: relatorio };
  return { ...base, tipo: "texto", texto };
}

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

export function ehDesfazer(texto: string): boolean {
  return /^(desfaz|desfazer|apaga|apagar|cancela|cancelar)\b/.test(semAcento(texto));
}

/** Resposta à pergunta "Lançar mesmo assim?" digitada em vez de tocar no botão. */
export function ehSim(texto: string): boolean {
  return /^(sim|s|pode|lanca|lancar|isso|ok|yes)\b/.test(semAcento(texto)) && semAcento(texto).split(" ").length <= 3;
}

export function ehNao(texto: string): boolean {
  return /^(nao|n|no|deixa|esquece)\b/.test(semAcento(texto)) && semAcento(texto).split(" ").length <= 3;
}

/** "relatório", "resumo" ou "fechamento" digitado sozinho pede o relatório na hora. */
export function pedidoDeRelatorio(texto: string): TipoRelatorio | null {
  const t = semAcento(texto).replace(/[.!?]/g, "").trim();
  if (/^(fechamento|fechamento do mes)$/.test(t)) return "fechamento";
  if (/^(relatorio|resumo|resumo da semana|relatorio da semana)$/.test(t)) return "semanal";
  return null;
}

export function ehPedidoDeVencidas(texto: string): boolean {
  return /^(vencidas|contas vencidas|contas|dar baixa|baixa)$/.test(semAcento(texto).replace(/[.!?]/g, "").trim());
}

/** "paguei 1 3", "paguei 1,3 e 5", "paguei todas" -> números (a partir de 1) ou "todas". */
export function pedidoDeBaixa(texto: string): number[] | "todas" | null {
  const t = semAcento(texto).replace(/[.!?]/g, "").trim();
  const m = /^(paguei|pagas)\s+(.+)$/.exec(t);
  if (!m) return null;
  if (/^(todas|tudo|todas elas)$/.test(m[2])) return "todas";
  if (!/^[\d\s,e]+$/.test(m[2])) return null;
  const nums = [...new Set((m[2].match(/\d+/g) ?? []).map(Number).filter((n) => n > 0))];
  return nums.length ? nums : null;
}

export function ehAjuda(texto: string): boolean {
  return /^(oi|ola|ajuda|menu|help|bom dia|boa tarde|boa noite)\b/.test(semAcento(texto));
}

/**
 * Nomes da casa para o Whisper escrever certo no áudio (vai no campo "prompt" da transcrição).
 * O Whisper usa o texto como exemplo de grafia: basta o nome bem escrito, não a pronúncia.
 * Limite da Groq: ~224 tokens, por isso a lista é curta e sem repetir.
 */
export const NOMES_DA_CASA = [
  // família e bancos
  "Diego", "Jô", "João", "Miguel", "Mercado Pago", "Nubank", "Sicredi", "Inter", "Banco do Brasil", "Asaas",
  // trabalho e negócios
  "Plantrix", "Famato", "Logorama", "Contabilivre", "Studio Pilates", "Espaço",
  // pessoas e lugares do dia a dia
  "Jonatan", "Terezinha", "Leonardo Sarno", "Elio Pedro", "Nilce", "Amazonia", "Oglacyr", "Vagner",
  "Sic Bartão", "Marcos Riccelly", "Marcos Garbin", "Purifikar", "Melissa", "E.L Imobiliária",
  // serviços
  "iFood", "Pix", "Magnific", "Anthropic", "Adobe", "Microsoft 365", "Google One",
];

export function promptDaTranscricao(nomes: string[] = NOMES_DA_CASA): string {
  return `Gastos e entradas da família no Pix, débito ou cartão. Nomes: ${[...new Set(nomes)].join(", ")}.`;
}

export const AJUDA = [
  "Oi! Me mande um gasto ou uma entrada que eu lanço no app. Exemplos:",
  "• mercado 85 cartão MP",
  "• gasolina 200 pix Sicredi",
  "• recebi 1500 aluguel",
  "• foto ou PDF de um comprovante",
  "• áudio falando o gasto (ex.: \"gastei 85 no mercado no cartão MP\")",
  "Errou? Toque em *Corrigir* embaixo do lançamento, ou escreva, por exemplo: *corrige cartão nubank*, *corrige valor 85*, *corrige categoria mercado*, *corrige data 28/11*.",
  "Para apagar o último que lancei, responda *desfaz*.",
  "Quer ver como está o mês? Mande *resumo* (ou *fechamento*, para o mês passado).",
  "Para dar baixa em contas já pagas, mande *vencidas*.",
  "Para achar um lançamento, mande *busca* e o que lembrar (ex.: busca 60 nubank 28/10).",
  "Para ver o que falta das compras parceladas, mande *parcelas* (ou *parcelas mercado pago*, *parcelas geladeira*).",
].join("\n");

type Cadastros = {
  contas: Conta[];
  cartoes: Cartao[];
  categoriasDaCasa: Categoria[];
  regras: RegraCategoria[];
  lancamentos: Lancamento[];
  finais?: Record<string, string>; // final do cartão (4 dígitos) -> id do cartão, aprendido nas correções
};

/** Leitura da IA -> registro da tabela lancamentos, escolhendo conta, cartão e categoria. */
export function montarLancamento(
  l: Leitura,
  quem: Exclude<Dono, "casa">,
  c: Cadastros,
  extra: { hoje: string; whatsappId: string; criadoPor: string | null },
): Partial<Lancamento> & { whatsapp_id: string } {
  const contas = c.contas.filter((x) => x.ativo);
  const cartoes = c.cartoes.filter((x) => x.ativo);
  const daPessoa = <T extends { dono: Dono }>(lista: T[]) => lista.find((x) => x.dono === quem) ?? lista[0];

  const tipo = l.tipo;
  let forma = tipo === "transferencia" ? "pix" : l.forma;
  let cartao: Cartao | undefined;
  if (forma === "credito") {
    const peloFinal = l.final_cartao ? cartoes.find((x) => x.id === c.finais?.[l.final_cartao!]) : undefined;
    cartao = peloFinal ?? combinar(cartoes, l.instituicao) ?? daPessoa(cartoes);
    if (!cartao) forma = "pix"; // sem cartão cadastrado não dá para lançar no crédito
  }
  const conta = forma === "credito" ? undefined : combinar(contas, l.instituicao) ?? daPessoa(contas);
  const destino = tipo === "transferencia" ? combinar(contas.filter((x) => x.id !== conta?.id), l.instituicao_destino) : undefined;

  let categoria_id: string | null = null;
  if (tipo === "saida") {
    const pelaIA = l.categoria ? c.categoriasDaCasa.find((x) => semAcento(x.nome) === semAcento(l.categoria!)) : undefined;
    categoria_id = pelaIA?.id ?? sugerirCategorias(l.descricao, c.categoriasDaCasa, c.regras, c.lancamentos, 1)[0] ?? null;
  }

  return {
    tipo,
    valor: l.valor,
    data: l.data ?? extra.hoje,
    descricao: l.descricao || null,
    forma,
    conta_id: conta?.id ?? null,
    cartao_id: cartao?.id ?? null,
    parcelas: forma === "credito" ? l.parcelas : 1,
    fonte_id: null,
    categoria_id,
    de_quem: "casa",
    ...(tipo === "transferencia" ? { conta_destino_id: destino?.id ?? null } : {}),
    criado_por: extra.criadoPor,
    whatsapp_id: extra.whatsappId,
  };
}

/** Resposta curta para o WhatsApp dizendo o que foi lançado. */
export function textoConfirmacao(r: Partial<Lancamento>, c: Pick<Cadastros, "contas" | "cartoes" | "categoriasDaCasa">, hoje: string): string {
  const nomeTipo = r.tipo === "entrada" ? "Entrada" : r.tipo === "transferencia" ? "Entre contas" : "Saída";
  const onde =
    r.forma === "credito"
      ? `cartão ${c.cartoes.find((x) => x.id === r.cartao_id)?.nome ?? ""}${(r.parcelas ?? 1) > 1 ? ` em ${r.parcelas}x` : ""}`
      : `${NOME_FORMA[r.forma ?? "pix"]} ${c.contas.find((x) => x.id === r.conta_id)?.nome ?? ""}`;
  const para = r.tipo === "transferencia" ? ` → ${c.contas.find((x) => x.id === r.conta_destino_id)?.nome ?? "?"}` : "";
  const categoria = c.categoriasDaCasa.find((x) => x.id === r.categoria_id)?.nome;
  const quando = r.data === hoje ? "hoje" : dataCurta(r.data ?? hoje);
  return [
    `✅ Lancei: ${nomeTipo} de ${reais(r.valor ?? 0)}`,
    [r.descricao, categoria && `categoria ${categoria}`, `${onde.trim()}${para}`, quando].filter(Boolean).join(" · "),
    r.tipo === "saida" && !categoria ? "Sem categoria: escolha no app em Lançamentos." : "",
  ].filter(Boolean).join("\n");
}

// ---------- correção pelo WhatsApp ----------

/** "corrige cartão nubank", "era no pix", "muda valor 85"... */
export function ehCorrecao(texto: string): boolean {
  return /^(corrige|corrigir|corrija|correcao|corrigi|troca|trocar|troque|muda|mudar|mude|era)\b/.test(semAcento(texto));
}

type CadastrosCorrecao = Pick<Cadastros, "contas" | "cartoes" | "categoriasDaCasa">;

/** Apelidos que o casal usa -> nome do banco. */
function expandir(t: string): string {
  return ` ${t} `.replace(/ mp /g, " mercado pago ").replace(/ nu /g, " nubank ").replace(/ bb /g, " banco do brasil ").trim();
}

/**
 * Recado de correção -> o que muda no lançamento (ou null se não entendeu).
 * Entende cartão/conta, forma (pix, débito, crédito, dinheiro), valor, categoria e data.
 */
export function pedidoDeCorrecao(
  texto: string,
  atual: Partial<Lancamento>,
  c: CadastrosCorrecao,
  hoje: string,
): Partial<Lancamento> | null {
  let t = expandir(semAcento(texto).replace(/[!?]/g, " ").replace(/\s+/g, " "))
    .replace(/^(corrige|corrigir|corrija|correcao|corrigi|troca|trocar|troque|muda|mudar|mude|era)\b\s*/, "")
    .replace(/^(o|a|no|na|pra|para|pro)\s+/, "");
  const muda: Partial<Lancamento> = {};

  // categoria: tudo depois da palavra "categoria"
  const cat = /\bcategoria\s+(?:para\s+|pra\s+|de\s+)?(.+)$/.exec(t);
  if (cat) {
    const achada = acharCategoria(cat[1], c.categoriasDaCasa);
    if (!achada) return null;
    muda.categoria_id = achada.id;
    t = t.slice(0, cat.index).trim();
  }

  // data: 28/11, 28/11/2026, ontem, hoje
  const d = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(t);
  if (d) {
    const ano = d[3] ? (d[3].length === 2 ? `20${d[3]}` : d[3]) : hoje.slice(0, 4);
    const data = `${ano}-${d[2].padStart(2, "0")}-${d[1].padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(data))) muda.data = data > hoje && !d[3] ? `${Number(ano) - 1}${data.slice(4)}` : data;
    t = t.replace(d[0], " ");
  } else if (/\bontem\b/.test(t)) {
    muda.data = new Date(Date.parse(hoje) - 86400000).toISOString().slice(0, 10);
    t = t.replace(/\bontem\b/, " ");
  } else if (/\bhoje\b/.test(t) && /\bdata\b/.test(t)) {
    muda.data = hoje;
    t = t.replace(/\bhoje\b/, " ");
  }
  t = t.replace(/\bdata\b/, " ");

  // valor: "valor 85", "85,90", "r$ 1.200"
  const v = /(?:r\$\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/.exec(t);
  if (v) {
    const n = Number(v[1].replace(/\.(?=\d{3}\b)/g, "").replace(",", "."));
    if (n > 0) muda.valor = Math.round(n * 100) / 100;
    t = t.replace(v[0], " ");
  }
  t = t.replace(/\b(valor|reais|real|de|do|da|em|no|na|o|a|pra|para|pro|e|foi|era|nao|errado|certo|e o)\b/g, " ").replace(/\s+/g, " ").trim();

  // forma e onde
  const querCartao = /\b(cartao|credito)\b/.test(t);
  const querDebito = /\bdebito\b/.test(t);
  const querPix = /\bpix\b/.test(t);
  const querDinheiro = /\bdinheiro\b/.test(t);
  const nome = t.replace(/\b(cartao|credito|debito|pix|dinheiro|conta|banco)\b/g, " ").replace(/\s+/g, " ").trim();
  const cartoes = c.cartoes.filter((x) => x.ativo);
  const contas = c.contas.filter((x) => x.ativo);
  const cartaoAchado = nome ? combinar(cartoes, nome) : undefined;
  const contaAchada = nome ? combinar(contas, nome) : undefined;

  const categoriaExata = nome && !querCartao && !querDebito && !querPix && !querDinheiro
    ? c.categoriasDaCasa.find((x) => semAcento(x.nome) === nome) : undefined;

  if (categoriaExata) muda.categoria_id = categoriaExata.id;
  else if (querCartao || (!querDebito && !querPix && !querDinheiro && cartaoAchado && (atual.forma === "credito" || !contaAchada))) {
    const k = cartaoAchado ?? (atual.cartao_id ? cartoes.find((x) => x.id === atual.cartao_id) : undefined);
    if (!k || (nome && !cartaoAchado)) return null;
    Object.assign(muda, { forma: "credito", cartao_id: k.id, conta_id: null });
  } else if (querDebito || querPix || querDinheiro || contaAchada) {
    const forma = querDebito ? "debito" : querPix ? "pix" : querDinheiro ? "dinheiro" : atual.forma === "credito" ? "debito" : atual.forma;
    const k = contaAchada ?? (atual.conta_id ? contas.find((x) => x.id === atual.conta_id) : undefined) ?? contas[0];
    if (nome && !contaAchada) return null;
    Object.assign(muda, { forma, conta_id: k?.id ?? null, cartao_id: null, parcelas: 1 });
  } else if (nome && !muda.categoria_id) {
    // só um nome que não é banco: tenta como categoria ("corrige mercado")
    const achada = acharCategoria(nome, c.categoriasDaCasa);
    if (!achada) return null;
    muda.categoria_id = achada.id;
  }
  return Object.keys(muda).length ? muda : null;
}

function acharCategoria(texto: string, lista: Categoria[]): Categoria | undefined {
  const alvo = semAcento(texto).trim();
  if (!alvo) return undefined;
  return lista.find((x) => semAcento(x.nome) === alvo)
    ?? lista.find((x) => semAcento(x.nome).startsWith(alvo) || alvo.startsWith(semAcento(x.nome)))
    ?? lista.find((x) => semAcento(x.nome).split(/\s+/).some((p) => p.length > 3 && alvo.includes(p)));
}

/** Itens da lista "Qual o certo?" (o WhatsApp aceita até 10, com título de até 24 letras). */
export function opcoesDeCorrecao(lancId: string, final: string | null, c: Pick<Cadastros, "contas" | "cartoes">) {
  const fim = final ? `:${final}` : "";
  const cartoes = c.cartoes.filter((x) => x.ativo).slice(0, 10)
    .map((k) => ({ id: `cartao:${lancId}:${k.id}${fim}`, title: `Cartão ${k.nome}`.slice(0, 24) }));
  const contas = c.contas.filter((x) => x.ativo).slice(0, 10 - cartoes.length)
    .map((k) => ({ id: `conta:${lancId}:${k.id}`, title: `Pix/débito ${k.nome}`.slice(0, 24) }));
  return [
    ...(cartoes.length ? [{ title: "Cartões de crédito", rows: cartoes }] : []),
    ...(contas.length ? [{ title: "Contas", rows: contas }] : []),
  ];
}
