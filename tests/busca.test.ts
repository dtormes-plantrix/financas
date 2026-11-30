import { describe, expect, it } from "vitest";
import { ehBusca, filtrarBusca, pedidoDeBusca, textoBusca } from "../src/lib/busca";
import { recadoDeTexto } from "../src/lib/whatsapp";
import type { Cartao, Conta, Lancamento } from "../src/lib/tipos";

const conta = (id: string, nome: string): Conta =>
  ({ id, nome, dono: "jo", ativo: true, limite_cheque_especial: null, saldo: null, saldo_atualizado_em: null });
const cartao = (id: string, nome: string): Cartao =>
  ({ id, nome, dono: "jo", ativo: true, limite: null, dia_fechamento: 20, dia_vencimento: 27, conta_pagamento_id: null, limite_usado: null, limite_atualizado_em: null });
const cad = { contas: [conta("c1", "Mercado Pago"), conta("c2", "Sicredi")], cartoes: [cartao("k1", "Nubank"), cartao("k2", "Mercado Pago")] };
const lanc = (p: Partial<Lancamento>): Lancamento => ({
  id: Math.random().toString(), tipo: "saida", valor: 0, data: "2026-10-28", descricao: null, forma: "credito",
  conta_id: null, cartao_id: "k1", parcelas: 1, fonte_id: null, categoria_id: null, de_quem: "casa", criado_por: null,
  criado_em: "2026-11-01T00:00:00Z", ...p,
});
const hoje = "2026-11-30";

describe("busca pelo WhatsApp", () => {
  it("reconhece o pedido (texto e áudio)", () => {
    expect(ehBusca("busca 60 nubank 28/10")).toBe(true);
    expect(ehBusca("Tem algum gasto de R$ 60, dia 28/10, cartão Nubank?")).toBe(true);
    expect(ehBusca("mercado 85 cartão MP")).toBe(false);
    expect(ehBusca("consulta médica 300 pix")).toBe(false);
    expect(recadoDeTexto({ id: "1", de: "5" }, "Procura farmácia outubro").tipo).toBe("busca");
  });

  it("lê valor, data e cartão", () => {
    const b = pedidoDeBusca("busca 60 nubank 28/10", hoje, cad)!;
    expect(b).toMatchObject({ valor: 60, comCentavos: false, de: "2026-10-28", ate: "2026-10-28", ondeTexto: "nubank", palavras: [] });
    const a = pedidoDeBusca("Busca 60 reais no Nubank dia 28 de outubro", hoje, cad)!;
    expect(a).toMatchObject({ valor: 60, de: "2026-10-28", ondeTexto: "nubank", palavras: [] });
    const c = pedidoDeBusca("tem algum gasto de R$ 60,50, dia 28/10, cartão Nubank?", hoje, cad)!;
    expect(c).toMatchObject({ valor: 60.5, comCentavos: true, ondeTexto: "nubank", palavras: [] });
  });

  it("mês, texto, forma e apelido", () => {
    const b = pedidoDeBusca("procura farmácia outubro", hoje, cad)!;
    expect(b).toMatchObject({ de: "2026-10-01", ate: "2026-10-31", palavras: ["farmacia"] });
    expect(pedidoDeBusca("busca 150 pix", hoje, cad)).toMatchObject({ valor: 150, forma: "pix" });
    expect(pedidoDeBusca("busca mp dezembro", hoje, cad)).toMatchObject({ ondeTexto: "mercado pago", de: "2025-12-01" });
  });

  it("filtra: valor sem centavos, parcela e cartão", () => {
    const lista = [
      lanc({ valor: 60.9, descricao: "Farmácia" }),
      lanc({ valor: 180, parcelas: 3, descricao: "Tênis" }),
      lanc({ valor: 60, cartao_id: "k2", descricao: "Outro cartão" }),
      lanc({ valor: 60, data: "2026-10-27" }),
    ];
    const b = pedidoDeBusca("busca 60 nubank 28/10", hoje, cad)!;
    expect(filtrarBusca(lista, b, cad).map((l) => l.descricao)).toEqual(["Farmácia", "Tênis"]);
  });

  it("monta a resposta e avisa quando não acha", () => {
    const b = pedidoDeBusca("busca 60 nubank 28/10", hoje, cad)!;
    const achados = filtrarBusca([lanc({ valor: 60, descricao: "Padaria" })], b, cad);
    const t = textoBusca(b, achados, () => "importado");
    expect(t).toContain("28/10 · Padaria");
    expect(t).toContain("cartão Nubank · importado");
    expect(textoBusca(b, [], () => "")).toContain("faturas que ainda não foram importadas");
  });
});
