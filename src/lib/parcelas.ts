// Compras parceladas em aberto, pelo WhatsApp: "parcelas", "parcelas mercado pago", "parcelas geladeira".
// Conta como em aberto toda parcela cuja fatura ainda não venceu (a fatura que vence neste mês
// conta até o dia do vencimento). Não depende da internet: a rota pega os dados e estas funções montam a resposta.

import { chaveMes, nomeMes, parcelasDaCompra, type Mes } from "./fatura";
import { dataCurta, reais } from "./formato";
import type { Cartao, Lancamento } from "./tipos";

const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const APELIDOS: Record<string, string> = { mp: "mercado pago", nu: "nubank", mercadopago: "mercado pago" };
const VAZIAS = new Set(
  ("a o as os de do da dos das no na nos nas em um uma e com por para pra que qual quais sao meu minha meus minhas " +
    "tenho tem cartao compra compras parcela parcelas parcelada parceladas parcelado parcelados parcelamento parcelamentos " +
    "falta faltam quanto pagar ainda ver mostra mostrar me lista listar aberto aberta abertas abertos todas todos")
    .split(" "),
);
// Começo do pedido: "parcelas ...", "quais parcelas ...", "compras parceladas ...", "o que tenho parcelado ..."
const GATILHO =
  /^(?:(?:quais|qual|minhas|me mostra|mostra|mostrar|ver|lista|listar)\s+(?:sao\s+)?(?:as\s+|os\s+|minhas\s+|meus\s+)?)?(?:compras\s+)?(?:parcelas?|parcelad[oa]s?|parcelamentos?)\b|^o que (?:eu\s+)?tenho parcelado\b|^quanto falta (?:pagar\s+)?(?:de|da|do|das|dos|nas?|nos?)?\s*parcelas?\b/;

export type PedidoParcelas = { cartaoTexto?: string; palavras: string[] };

/** Sem número no texto, para não confundir com um lançamento ("parcela do carro 1014 pix"). */
export function ehPedidoDeParcelas(texto: string): boolean {
  const t = semAcento(texto).replace(/[?!.]+$/g, "");
  return GATILHO.test(t) && !/\d/.test(t);
}

/** "parcelas mercado pago" -> cartão; "parcelas geladeira" -> trecho da descrição. */
export function pedidoDeParcelas(texto: string, cartoes: Pick<Cartao, "nome">[]): PedidoParcelas {
  let t = semAcento(texto).replace(/[?!.,]+/g, " ");
  for (const [ap, nome] of Object.entries(APELIDOS)) t = t.replace(new RegExp(`\\b${ap}\\b`), nome);
  const p: PedidoParcelas = { palavras: [] };
  const nomes = [...new Set(cartoes.map((k) => semAcento(k.nome)))].sort((a, c) => c.length - a.length);
  for (const n of nomes) {
    const re = new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (re.test(t)) {
      p.cartaoTexto = n;
      t = t.replace(re, " ");
      break;
    }
  }
  p.palavras = t.split(/[^a-z0-9]+/).filter((x) => x.length > 1 && !VAZIAS.has(x) && !/^\d+$/.test(x));
  return p;
}

export type CompraParcelada = {
  descricao: string;
  data: string;
  cartao: string;
  total: number;
  parcela: number; // valor da próxima parcela a pagar
  proxima: number; // número da próxima parcela a pagar
  de: number;
  falta: number;
  ultima: Mes;
};

/** Primeira fatura ainda não vencida: a deste mês até o dia do vencimento, depois a do mês seguinte. */
export function faturaEmAberto(hoje: string, cartao: Pick<Cartao, "dia_vencimento">): Mes {
  const [ano, mes, dia] = hoje.split("-").map(Number);
  if (dia <= cartao.dia_vencimento) return { ano, mes };
  return mes === 12 ? { ano: ano + 1, mes: 1 } : { ano, mes: mes + 1 };
}

export function parcelasEmAberto(lista: Lancamento[], cartoes: Cartao[], hoje: string, p: PedidoParcelas): CompraParcelada[] {
  const out: CompraParcelada[] = [];
  for (const l of lista) {
    if (l.tipo !== "saida" || l.forma !== "credito" || !l.cartao_id || (l.parcelas ?? 1) <= 1) continue;
    const k = cartoes.find((c) => c.id === l.cartao_id);
    if (!k) continue;
    if (p.cartaoTexto && semAcento(k.nome) !== p.cartaoTexto) continue;
    const desc = semAcento(l.descricao ?? "");
    if (p.palavras.length && !p.palavras.every((x) => desc.includes(x))) continue;
    const aberta = chaveMes(faturaEmAberto(hoje, k));
    const todas = parcelasDaCompra(l.data, Number(l.valor), l.parcelas, k);
    const faltam = todas.filter((x) => chaveMes(x.fatura) >= aberta);
    if (!faltam.length) continue;
    out.push({
      descricao: l.descricao || "(sem descrição)",
      data: l.data,
      cartao: k.nome,
      total: Number(l.valor),
      parcela: faltam[0].valor,
      proxima: faltam[0].numero,
      de: l.parcelas,
      falta: Math.round(faltam.reduce((s, x) => s + x.valor, 0) * 100) / 100,
      ultima: todas[todas.length - 1].fatura,
    });
  }
  return out.sort((a, c) => (a.cartao === c.cartao ? c.falta - a.falta : a.cartao.localeCompare(c.cartao)));
}

/** Resposta do WhatsApp: as compras de cada cartão, a parcela da vez, quanto falta e o total. */
export function textoParcelas(p: PedidoParcelas, compras: CompraParcelada[]): string {
  const filtro = [p.cartaoTexto ? `no ${p.cartaoTexto.replace(/\b\w/g, (c) => c.toUpperCase())}` : "", p.palavras.length ? `com "${p.palavras.join(" ")}"` : ""]
    .filter(Boolean).join(" ");
  if (!compras.length) {
    return [
      `💳 Não achei compra parcelada em aberto${filtro ? ` ${filtro}` : ""}.`,
      "Só aparecem as compras lançadas com o número de parcelas (ex.: tv 3000 cartão MP 10x).",
    ].join("\n");
  }
  const linhas: string[] = [`💳 Compras parceladas em aberto${filtro ? ` ${filtro}` : ""}:`];
  const cartoes = [...new Set(compras.map((c) => c.cartao))];
  for (const nome of cartoes) {
    const doCartao = compras.filter((c) => c.cartao === nome);
    if (cartoes.length > 1 || !p.cartaoTexto) linhas.push("", `*${nome}*`);
    for (const c of doCartao.slice(0, 15)) {
      linhas.push(
        `• ${c.descricao} (${dataCurta(c.data)}) · parcela ${c.proxima}/${c.de} de ${reais(c.parcela)} · falta ${reais(c.falta)} · até ${nomeMes(c.ultima, true)}`,
      );
    }
    if (doCartao.length > 15) linhas.push(`…e mais ${doCartao.length - 15}.`);
    if (cartoes.length > 1) linhas.push(`Falta no ${nome}: ${reais(doCartao.reduce((s, c) => s + c.falta, 0))}`);
  }
  const total = compras.reduce((s, c) => s + c.falta, 0);
  const porMes = compras.reduce((s, c) => s + c.parcela, 0);
  linhas.push("", `Total que falta: ${reais(total)} (as próximas parcelas somam ${reais(porMes)})`);
  return linhas.join("\n");
}
