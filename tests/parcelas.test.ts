import { describe, expect, it } from "vitest";
import { ehPedidoDeParcelas, parcelasEmAberto, pedidoDeParcelas, textoParcelas } from "../src/lib/parcelas";
import { recadoDeTexto } from "../src/lib/whatsapp";
import type { Cartao, Lancamento } from "../src/lib/tipos";

const cartao = (id: string, nome: string, f: number, v: number): Cartao =>
  ({ id, nome, dono: "diego", ativo: true, limite: null, dia_fechamento: f, dia_vencimento: v, conta_pagamento_id: null, limite_usado: null, limite_atualizado_em: null });
const cartoes = [cartao("mp", "Mercado Pago", 5, 13), cartao("nu", "Nubank", 20, 27)];
const lanc = (p: Partial<Lancamento>): Lancamento => ({
  id: Math.random().toString(), tipo: "saida", valor: 0, data: "2026-10-01", descricao: null, forma: "credito",
  conta_id: null, cartao_id: "mp", parcelas: 1, fonte_id: null, categoria_id: null, de_quem: "casa", criado_por: null,
  criado_em: "2026-11-01T00:00:00Z", ...p,
});
const hoje = "2026-12-03";

describe("parcelas pelo WhatsApp", () => {
  it("reconhece o pedido sem confundir com lançamento", () => {
    for (const t of ["parcelas", "Parcelas mercado pago", "quais são as parcelas do Nubank?", "compras parceladas MP", "o que eu tenho parcelado", "minhas parcelas", "parcelas geladeira"])
      expect(ehPedidoDeParcelas(t)).toBe(true);
    for (const t of ["parcela do carro 1014 pix", "mercado 85 cartão MP", "busca parcelas"]) expect(ehPedidoDeParcelas(t)).toBe(false);
    expect(recadoDeTexto({ id: "1", de: "5" }, "parcelas mp").tipo).toBe("parcelas");
    expect(recadoDeTexto({ id: "1", de: "5" }, "tv 3000 cartão MP 10x").tipo).toBe("texto");
  });

  it("lê cartão (e apelido) e trecho da compra", () => {
    expect(pedidoDeParcelas("parcelas mp", cartoes)).toEqual({ cartaoTexto: "mercado pago", palavras: [] });
    expect(pedidoDeParcelas("quais as parcelas do cartão Nubank?", cartoes)).toEqual({ cartaoTexto: "nubank", palavras: [] });
    expect(pedidoDeParcelas("parcelas geladeira", cartoes)).toEqual({ palavras: ["geladeira"] });
  });

  it("calcula a parcela da vez e quanto falta", () => {
    const lista = [
      // MP fecha 5, vence 13: compra 01/10 -> 1ª fatura out/26; em 03/12 a aberta é dez -> parcela 3 de 10
      lanc({ descricao: "Geladeira", valor: 3000, parcelas: 10, data: "2026-10-01" }),
      // já acabou: 2 parcelas, out e nov
      lanc({ descricao: "Tênis", valor: 200, parcelas: 2, data: "2026-10-01" }),
      // à vista não entra
      lanc({ descricao: "Mercado", valor: 85 }),
      lanc({ descricao: "Celular", valor: 1200, parcelas: 12, cartao_id: "nu", data: "2026-11-25" }),
    ];
    const todas = parcelasEmAberto(lista, cartoes, hoje, { palavras: [] });
    expect(todas.map((c) => c.descricao)).toEqual(["Geladeira", "Celular"]);
    expect(todas[0]).toMatchObject({ proxima: 3, de: 10, parcela: 300, falta: 2400, ultima: { ano: 2027, mes: 7 } });
    // Nubank fecha 20, vence 27: compra 25/11 -> 1ª fatura jan/27, ainda não começou
    expect(todas[1]).toMatchObject({ proxima: 1, falta: 1200 });
    const mp = parcelasEmAberto(lista, cartoes, hoje, pedidoDeParcelas("parcelas mp", cartoes));
    expect(mp).toHaveLength(1);
    // depois do dia 13 a fatura de dezembro já venceu
    expect(parcelasEmAberto(lista, cartoes, "2026-12-14", { palavras: ["geladeira"] })[0]).toMatchObject({ proxima: 4, falta: 2100 });
  });

  it("monta a resposta", () => {
    const p = pedidoDeParcelas("parcelas mp", cartoes);
    const txt = textoParcelas(p, parcelasEmAberto([lanc({ descricao: "Geladeira", valor: 3000, parcelas: 10 })], cartoes, hoje, p));
    expect(txt).toContain("no Mercado Pago");
    expect(txt).toContain("parcela 3/10");
    expect(txt).toMatch(/falta R\$\s2\.400,00/);
    expect(textoParcelas({ palavras: ["sofa"] }, [])).toContain("Não achei");
  });
});
