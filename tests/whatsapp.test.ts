import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { normalizar } from "../src/lib/comprovante";
import { assinaturaValida, ehCorrecao, ehDesfazer, opcoesDeCorrecao, pedidoDeCorrecao, lerPessoas, montarLancamento, quemEnviou, promptDaTranscricao, recadoDeTexto, recadosDoPacote, textoConfirmacao } from "../src/lib/whatsapp";
import type { Cartao, Categoria, Conta } from "../src/lib/tipos";

const conta = (id: string, nome: string, dono: "diego" | "jo"): Conta =>
  ({ id, nome, dono, ativo: true, limite_cheque_especial: null, saldo: null, saldo_atualizado_em: null });
const cartao = (id: string, nome: string, dono: "diego" | "jo"): Cartao =>
  ({ id, nome, dono, ativo: true, limite: null, dia_fechamento: 5, dia_vencimento: 13, conta_pagamento_id: null, limite_usado: null, limite_atualizado_em: null });
const cad = {
  contas: [conta("c1", "Mercado Pago", "diego"), conta("c2", "Sicredi", "jo")],
  cartoes: [cartao("k1", "Mercado Pago", "diego"), cartao("k2", "Nubank", "jo")],
  categoriasDaCasa: [{ id: "m", nome: "Mercado" }, { id: "b", nome: "Bares e restaurantes" }] as Categoria[],
  regras: [],
  lancamentos: [],
};
const extra = { hoje: "2026-11-17", whatsappId: "wamid.1", criadoPor: "u1" };

describe("whatsapp", () => {
  it("confere a assinatura da Meta", () => {
    const corpo = '{"a":1}';
    const ass = "sha256=" + createHmac("sha256", "segredo").update(corpo).digest("hex");
    expect(assinaturaValida(corpo, ass, "segredo")).toBe(true);
    expect(assinaturaValida(corpo + " ", ass, "segredo")).toBe(false);
    expect(assinaturaValida(corpo, null, "segredo")).toBe(false);
  });

  it("reconhece o número com ou sem o 9", () => {
    const p = lerPessoas("5565999990000:diego, +55 65 98888-0000:Jo");
    expect(quemEnviou("556599990000", p)).toBe("diego");
    expect(quemEnviou("5565988880000", p)).toBe("jo");
    expect(quemEnviou("5511912345678", p)).toBeNull();
  });

  it("tira os recados do pacote", () => {
    const pacote = { entry: [{ changes: [{ value: { messages: [
      { id: "a", from: "1", type: "text", text: { body: "mercado 85" } },
      { id: "b", from: "1", type: "image", image: { id: "m1", caption: "" } },
      { id: "c", from: "1", type: "sticker" },
      { id: "d", from: "1", type: "audio", audio: { id: "m2", mime_type: "audio/ogg; codecs=opus", voice: true } },
      { id: "e", from: "1", type: "text", text: { body: "resumo" } },
    ], statuses: [{}] } }] }] };
    expect(recadosDoPacote(pacote).map((r) => r.tipo)).toEqual(["texto", "arquivo", "outro", "audio", "relatorio"]);
    expect(recadosDoPacote({ entry: [{ changes: [{ value: { statuses: [{}] } }] }] })).toEqual([]);
  });

  it("áudio transcrito vira o mesmo recado que o texto", () => {
    const b = { id: "x", de: "1" };
    expect(recadoDeTexto(b, "Gastei 85 no mercado")).toEqual({ ...b, tipo: "texto", texto: "Gastei 85 no mercado" });
    expect(recadoDeTexto(b, "Resumo").tipo).toBe("relatorio");
    expect(recadoDeTexto(b, "paguei 1 e 3")).toEqual({ ...b, tipo: "baixa", quais: [1, 3] });
  });

  it("prompt da transcrição traz os nomes da casa e cabe no limite da Groq", () => {
    const p = promptDaTranscricao();
    expect(p).toContain("Terezinha");
    expect(p).toContain("Purifikar");
    expect(p.length).toBeLessThan(600); // ~224 tokens
  });

  it("monta a compra no cartão certo, com categoria", () => {
    const l = normalizar({ tipo: "saida", valor: 85, data: null, descricao: "Mercado", forma: "credito", parcelas: 1, instituicao: "Nubank", categoria: "mercado" });
    const r = montarLancamento(l, "diego", cad, extra);
    expect(r).toMatchObject({ cartao_id: "k2", conta_id: null, categoria_id: "m", data: "2026-11-17", whatsapp_id: "wamid.1", criado_por: "u1" });
    expect(textoConfirmacao(r, cad, extra.hoje)).toContain("cartão Nubank");
  });

  it("sem banco dito, usa a conta de quem mandou", () => {
    const l = normalizar({ tipo: "saida", valor: 30, descricao: "sorvete", forma: "pix" });
    expect(montarLancamento(l, "jo", cad, extra).conta_id).toBe("c2");
    const t = normalizar({ tipo: "transferencia", valor: 500, forma: "pix", instituicao: "Mercado Pago", instituicao_destino: "Sicredi" });
    expect(montarLancamento(t, "diego", cad, extra)).toMatchObject({ conta_id: "c1", conta_destino_id: "c2", categoria_id: null });
  });

  it("entende o desfaz", () => {
    expect(ehDesfazer("Desfaz")).toBe(true);
    expect(ehDesfazer("mercado 85")).toBe(false);
  });

  it("botões Corrigir/Desfazer e item da lista viram ação", () => {
    const pacote = (interactive: unknown) => ({ entry: [{ changes: [{ value: { messages: [{ id: "w1", from: "556599", type: "interactive", interactive }] } }] }] });
    expect(recadosDoPacote(pacote({ type: "button_reply", button_reply: { id: "corrigir:L1:7557" } }))[0]).toMatchObject({ tipo: "acao", acao: "corrigir:L1:7557" });
    expect(recadosDoPacote(pacote({ type: "list_reply", list_reply: { id: "cartao:L1:k2:7557" } }))[0]).toMatchObject({ tipo: "acao", acao: "cartao:L1:k2:7557" });
    expect(recadosDoPacote(pacote({ type: "button_reply", button_reply: { id: "sim" } }))[0]).toMatchObject({ tipo: "botao", resposta: "sim" });
  });

  it("aprende o cartão pelo final", () => {
    const l = normalizar({ tipo: "saida", valor: 50, forma: "credito", instituicao: "Mercado Pago", final_cartao: "1234" });
    expect(montarLancamento(l, "diego", { ...cad, finais: { "1234": "k2" } }, extra).cartao_id).toBe("k2");
    expect(montarLancamento(l, "diego", cad, extra).cartao_id).toBe("k1");
  });

  it("entende a correção escrita", () => {
    const atual = { tipo: "saida", forma: "credito", cartao_id: "k1", conta_id: null } as const;
    const h = "2026-12-01";
    expect(ehCorrecao("Corrige cartão nubank")).toBe(true);
    expect(ehCorrecao("mercado 85")).toBe(false);
    expect(pedidoDeCorrecao("corrige cartão nubank", atual, cad, h)).toEqual({ forma: "credito", cartao_id: "k2", conta_id: null });
    expect(pedidoDeCorrecao("era no nu", atual, cad, h)).toMatchObject({ cartao_id: "k2" });
    expect(pedidoDeCorrecao("corrige pix sicredi", atual, cad, h)).toMatchObject({ forma: "pix", conta_id: "c2", cartao_id: null });
    expect(pedidoDeCorrecao("corrige débito mp", atual, cad, h)).toMatchObject({ forma: "debito", conta_id: "c1" });
    expect(pedidoDeCorrecao("corrige valor 85,90", atual, cad, h)).toEqual({ valor: 85.9 });
    expect(pedidoDeCorrecao("corrige valor 1.200", atual, cad, h)).toEqual({ valor: 1200 });
    expect(pedidoDeCorrecao("corrige categoria bares", atual, cad, h)).toEqual({ categoria_id: "b" });
    expect(pedidoDeCorrecao("corrige mercado", atual, cad, h)).toEqual({ categoria_id: "m" });
    expect(pedidoDeCorrecao("corrige data 28/11", atual, cad, h)).toEqual({ data: "2026-11-28" });
    expect(pedidoDeCorrecao("corrige ontem", atual, cad, h)).toEqual({ data: "2026-11-30" });
    expect(pedidoDeCorrecao("corrige cartão itau", atual, cad, h)).toBeNull();
    expect(pedidoDeCorrecao("corrige", atual, cad, h)).toBeNull();
  });

  it("monta a lista de cartões e contas com no máximo 10 itens", () => {
    const secoes = opcoesDeCorrecao("L1", "7557", cad);
    expect(secoes[0].rows[1]).toEqual({ id: "cartao:L1:k2:7557", title: "Cartão Nubank" });
    expect(secoes[1].rows[0].id).toBe("conta:L1:c1");
    expect(secoes.flatMap((x) => x.rows).every((r) => r.title.length <= 24 && r.id.length <= 200)).toBe(true);
  });
});
