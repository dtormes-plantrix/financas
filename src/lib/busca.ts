// Busca de lançamentos pelo WhatsApp: "busca 60 nubank 28/10", "procura farmácia outubro".
// Todos os filtros são opcionais e se somam: valor, data (dia ou mês), cartão/conta/forma e trecho da descrição.
// Não depende da internet: a rota pega os lançamentos no banco e estas funções filtram e montam a resposta.

import { dataCurta, NOME_FORMA, reais } from "./formato";
import type { Cartao, Conta, Forma, Lancamento } from "./tipos";

export type Busca = {
  valor?: number; // com centavos: valor exato; sem centavos: qualquer centavo (60 acha 60,90)
  comCentavos?: boolean;
  de?: string; // AAAA-MM-DD
  ate?: string; // AAAA-MM-DD
  ondeTexto?: string; // nome de cartão ou conta, como foi escrito
  forma?: Forma;
  palavras: string[]; // trecho da descrição
};

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

const MESES = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const GATILHO =
  /^(busca|buscar|busque|procura|procurar|procure|pesquisa|pesquisar|consultar|acha|achar|ache|encontra|encontrar|tem algum|tem alguma|teve algum|teve alguma|existe algum|existe alguma)\b\s*/;
// Palavras que não servem para filtrar a descrição.
const VAZIAS = new Set(
  ("a o as os de do da dos das no na nos nas em um uma uns umas e com por para pra que qual quais algum alguma tem teve " +
    "existe gasto gastos gastei compra compras comprei lancamento lancamentos valor reais real r$ rs dia data mes cartao " +
    "conta banco feito feita foi pago paga paguei ai me mim tudo todos todas lancado lancada aqui ver mostra mostrar " +
    "busca buscar procura procurar pesquisa consulta acha encontra lista listar de")
    .split(" "),
);
const APELIDOS: Record<string, string> = { mp: "mercado pago", nu: "nubank", bb: "banco do brasil", "mercadopago": "mercado pago" };

/** "busca 60 nubank 28/10" -> filtros; null se o texto não for um pedido de busca. */
export function pedidoDeBusca(texto: string, hoje: string, cadastros: { contas: Pick<Conta, "nome">[]; cartoes: Pick<Cartao, "nome">[] }): Busca | null {
  let t = semAcento(texto).replace(/[?!]+$/g, "").trim();
  const g = GATILHO.exec(t);
  if (!g) return null;
  t = t.slice(g[0].length);
  const b: Busca = { palavras: [] };
  const [anoHoje] = hoje.split("-").map(Number);

  // data: 28/10, 28/10/2026, 28-10, "28 de outubro", "dia 28 de outubro de 2026"
  const ano = (a: string | undefined, mes: number, dia: number) => {
    if (a) return a.length === 2 ? 2000 + Number(a) : Number(a);
    // sem ano: a data mais recente que não passou de hoje
    const iso = `${anoHoje}-${String(mes).padStart(2, "0")}-${String(dia).padStart(2, "0")}`;
    return iso > hoje ? anoHoje - 1 : anoHoje;
  };
  const dia = (d: number, m: number, a: string | undefined) => {
    const iso = `${ano(a, m, d)}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    b.de = b.ate = iso;
  };
  const m1 = /\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/.exec(t);
  if (m1 && Number(m1[2]) >= 1 && Number(m1[2]) <= 12 && Number(m1[1]) >= 1 && Number(m1[1]) <= 31) {
    dia(Number(m1[1]), Number(m1[2]), m1[3]);
    t = t.replace(m1[0], " ");
  } else {
    const m2 = new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${MESES.join("|")})(?:\\s+de\\s+(\\d{4}))?\\b`).exec(t);
    if (m2) {
      dia(Number(m2[1]), MESES.indexOf(m2[2]) + 1, m2[3]);
      t = t.replace(m2[0], " ");
    } else {
      const m3 = new RegExp(`\\b(${MESES.join("|")})(?:\\s+(?:de\\s+)?(\\d{4}))?\\b`).exec(t);
      if (m3) {
        const mes = MESES.indexOf(m3[1]) + 1;
        const a = ano(m3[2], mes, 1);
        const fim = new Date(Date.UTC(a, mes, 0)).getUTCDate();
        b.de = `${a}-${String(mes).padStart(2, "0")}-01`;
        b.ate = `${a}-${String(mes).padStart(2, "0")}-${fim}`;
        t = t.replace(m3[0], " ");
      } else if (/\bontem\b/.test(t)) {
        b.de = b.ate = new Date(Date.parse(hoje) - 86400000).toISOString().slice(0, 10);
        t = t.replace(/\bontem\b/, " ");
      } else if (/\bhoje\b/.test(t)) {
        b.de = b.ate = hoje;
        t = t.replace(/\bhoje\b/, " ");
      }
    }
  }

  // valor: 60, 60,00, R$ 60, 1.234,56
  const mv = /(?:r\$\s*)?\b(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[,.]\d{1,2})?)\b/.exec(t);
  if (mv) {
    const bruto = mv[1];
    const centavos = /[,.]\d{1,2}$/.test(bruto) && !/^\d{1,3}(\.\d{3})+$/.test(bruto);
    const v = Number(bruto.replace(/\.(?=\d{3}\b)/g, "").replace(",", "."));
    if (v > 0) {
      b.valor = v;
      b.comCentavos = centavos && Math.round(v * 100) % 100 !== 0;
    }
    t = t.replace(mv[0], " ");
  }

  // forma de pagamento
  if (/\bpix\b/.test(t)) (b.forma = "pix"), (t = t.replace(/\bpix\b/, " "));
  else if (/\bdebito\b/.test(t)) (b.forma = "debito"), (t = t.replace(/\bdebito\b/, " "));
  else if (/\bdinheiro\b/.test(t)) (b.forma = "dinheiro"), (t = t.replace(/\bdinheiro\b/, " "));
  else if (/\bcredito\b/.test(t)) (b.forma = "credito"), (t = t.replace(/\bcredito\b/, " "));

  // cartão ou conta: nome cadastrado (ou apelido) que aparece no texto
  for (const [ap, nome] of Object.entries(APELIDOS)) t = t.replace(new RegExp(`\\b${ap}\\b`), nome);
  const nomes = [...new Set([...cadastros.cartoes, ...cadastros.contas].map((x) => semAcento(x.nome)))].sort((a, c) => c.length - a.length);
  for (const n of nomes) {
    const re = new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (re.test(t)) {
      b.ondeTexto = n;
      t = t.replace(re, " ");
      break;
    }
  }

  b.palavras = t.split(/[^a-z0-9.]+/).filter((p) => p.length > 1 && !VAZIAS.has(p) && !/^\d+$/.test(p));
  return b;
}

/** Começa com uma palavra de busca? ("busca", "procura", "tem algum"...) */
export function ehBusca(texto: string): boolean {
  return GATILHO.test(semAcento(texto));
}

export type Achado = Lancamento & { onde: string };

/** Aplica os filtros. Cartão: compra no crédito daquele cartão; conta: Pix/débito daquela conta. */
export function filtrarBusca(lista: Lancamento[], b: Busca, cad: { contas: Conta[]; cartoes: Cartao[] }): Achado[] {
  const cartaoIds = new Set(cad.cartoes.filter((k) => b.ondeTexto && semAcento(k.nome) === b.ondeTexto).map((k) => k.id));
  const contaIds = new Set(cad.contas.filter((k) => b.ondeTexto && semAcento(k.nome) === b.ondeTexto).map((k) => k.id));
  const bate = (v: number) =>
    b.comCentavos ? Math.abs(v - b.valor!) < 0.005 : Math.floor(v + 0.0001) === Math.floor(b.valor! + 0.0001);
  return lista
    .filter((l) => {
      if (b.de && l.data < b.de) return false;
      if (b.ate && l.data > b.ate) return false;
      if (b.forma && l.forma !== b.forma) return false;
      if (b.ondeTexto) {
        const ok = (l.cartao_id && cartaoIds.has(l.cartao_id)) || (l.conta_id && contaIds.has(l.conta_id)) ||
          (l.conta_destino_id && contaIds.has(l.conta_destino_id));
        if (!ok) return false;
      }
      if (b.valor !== undefined) {
        const parcela = l.parcelas > 1 ? Math.round((l.valor / l.parcelas) * 100) / 100 : null;
        if (!bate(Number(l.valor)) && !(parcela !== null && bate(parcela))) return false;
      }
      if (b.palavras.length) {
        const d = semAcento(l.descricao ?? "");
        if (!b.palavras.every((p) => d.includes(p))) return false;
      }
      return true;
    })
    .sort((a, c) => (a.data === c.data ? c.criado_em.localeCompare(a.criado_em) : c.data.localeCompare(a.data)))
    .map((l) => ({
      ...l,
      onde: l.forma === "credito"
        ? `cartão ${cad.cartoes.find((k) => k.id === l.cartao_id)?.nome ?? "?"}${l.parcelas > 1 ? ` ${l.parcelas}x` : ""}`
        : `${NOME_FORMA[l.forma]} ${cad.contas.find((k) => k.id === l.conta_id)?.nome ?? ""}`.trim(),
    }));
}

/** O que a pessoa pediu, em palavras, para a resposta. */
export function descreverBusca(b: Busca): string {
  const partes: string[] = [];
  if (b.valor !== undefined) partes.push(b.comCentavos ? reais(b.valor) : `R$ ${Math.floor(b.valor)}`);
  if (b.ondeTexto) partes.push(b.ondeTexto.replace(/\b\w/g, (c) => c.toUpperCase()));
  if (b.forma) partes.push(NOME_FORMA[b.forma]);
  if (b.de && b.de === b.ate) partes.push(`dia ${dataCurta(b.de)}`);
  else if (b.de && b.ate) partes.push(`${dataCurta(b.de)} a ${dataCurta(b.ate)}`);
  if (b.palavras.length) partes.push(`"${b.palavras.join(" ")}"`);
  return partes.join(", ") || "tudo";
}

export const LIMITE_BUSCA = 10;

/** Lista curta para o WhatsApp: data, descrição, valor, onde e quem lançou; no máximo 10, com o total. */
export function textoBusca(b: Busca, achados: Achado[], quemLancou: (l: Lancamento) => string): string {
  const pedido = descreverBusca(b);
  if (!b.valor && !b.de && !b.ondeTexto && !b.forma && !b.palavras.length) {
    return "🔎 O que você quer achar? Exemplos:\n• busca 60 nubank 28/10\n• busca farmácia outubro\n• busca 150 pix";
  }
  if (!achados.length) {
    return [
      `🔎 Não achei nada com ${pedido}.`,
      "Lembre: compras de faturas que ainda não foram importadas não aparecem. Tente com menos filtros (ex.: só o valor).",
    ].join("\n");
  }
  const sinal = (l: Lancamento) => (l.tipo === "entrada" ? "+" : l.tipo === "transferencia" ? "↔ " : "");
  const linhas = achados.slice(0, LIMITE_BUSCA).map(
    (l) => `• ${dataCurta(l.data)} · ${l.descricao || "(sem descrição)"} · ${sinal(l)}${reais(Number(l.valor))} · ${l.onde} · ${quemLancou(l)}`,
  );
  const total = achados.filter((l) => l.tipo === "saida").reduce((s, l) => s + Number(l.valor), 0);
  return [
    `🔎 ${achados.length === 1 ? "Achei 1 lançamento" : `Achei ${achados.length} lançamentos`} com ${pedido}:`,
    ...linhas,
    achados.length > LIMITE_BUSCA ? `…e mais ${achados.length - LIMITE_BUSCA}. Use mais filtros para ver os outros.` : "",
    achados.length > 1 && total > 0 ? `Total de saídas: ${reais(total)}` : "",
  ].filter(Boolean).join("\n");
}
