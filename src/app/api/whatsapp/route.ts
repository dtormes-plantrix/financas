// Endereço que recebe os recados do WhatsApp (WhatsApp Cloud API, da Meta).
//  - GET: a Meta confere o endereço uma vez, quando a gente cola ele no painel dela.
//  - POST: chega um recado. Responde "ok" na hora e faz o trabalho logo depois:
//    texto ("mercado 85 cartão MP"), áudio (transcrito pela Groq) ou foto/PDF de comprovante viram lançamento;
//    "desfaz" apaga o último lançamento que veio do WhatsApp; "busca 60 nubank 28/10" procura lançamentos.
//    Depois de lançar, manda os botões Corrigir (lista de cartões e contas) e Desfazer.
//    "corrige cartão nubank", "corrige valor 85", "corrige categoria mercado" corrigem o último lançamento.
//    Ao corrigir o cartão de um comprovante, guarda o final do cartão (tabela cartoes_finais) e acerta sozinho da próxima vez.
//    Se parecer repetido (mesmo valor e descrição parecida há poucos dias), pergunta
//    "Lançar mesmo assim?" com botões Sim/Não e guarda o lançamento em whatsapp_pendentes.
// Só aceita os números de WHATSAPP_PESSOAS (Diego e Jô). Os demais são ignorados.

import { after } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { heicParaJpeg } from "@/lib/heic";
import { lerComprovante, lerTexto, tipoDoArquivo, type Contexto, type Leitura } from "@/lib/comprovante";
import { carregarTudo } from "@/lib/dados";
import { reais } from "@/lib/formato";
import { chaveMes } from "@/lib/fatura";
import { contasSemBaixa, textoRelatorio, textoSemBaixa } from "@/lib/relatorio";
import { filtrarBusca, pedidoDeBusca, textoBusca } from "@/lib/busca";
import { parcelasEmAberto, pedidoDeParcelas, textoParcelas } from "@/lib/parcelas";
import { acharRepetido, DIAS_REPETIDO, textoRepetido } from "@/lib/repetido";
import type { Cartao, Categoria, Conta, GrupoCategoria, Lancamento, RegraCategoria } from "@/lib/tipos";
import {
  AJUDA,
  assinaturaValida,
  ehAjuda,
  ehCorrecao,
  ehDesfazer,
  ehNao,
  ehSim,
  lerPessoas,
  montarLancamento,
  opcoesDeCorrecao,
  pedidoDeCorrecao,
  promptDaTranscricao,
  quemEnviou,
  recadoDeTexto,
  recadosDoPacote,
  textoConfirmacao,
  type Recado,
} from "@/lib/whatsapp";

export const runtime = "nodejs";
export const maxDuration = 60;

const GRAPH = "https://graph.facebook.com/v21.0";
const limpar = (v: string | undefined) => (v ?? "").trim().replace(/^["']|["']$/g, "").trim();
const env = (nome: string) => limpar(process.env[nome]);
const TIPOS_ACEITOS = ["application/pdf", "image/jpeg", "image/png", "image/gif", "image/webp"];

function hojeEmCuiaba(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Cuiaba" }).format(new Date());
}

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const certo = env("WHATSAPP_VERIFICACAO");
  if (p.get("hub.mode") === "subscribe" && certo && p.get("hub.verify_token") === certo) {
    return new Response(p.get("hub.challenge") ?? "", { status: 200 });
  }
  return new Response("Código de verificação errado.", { status: 403 });
}

export async function POST(req: Request) {
  const corpo = await req.text();
  if (!assinaturaValida(corpo, req.headers.get("x-hub-signature-256"), env("WHATSAPP_APP_SECRET"))) {
    return new Response("Assinatura inválida.", { status: 401 });
  }
  let pacote: unknown;
  try {
    pacote = JSON.parse(corpo);
  } catch {
    return new Response("ok");
  }
  const recados = recadosDoPacote(pacote);
  // A Meta quer resposta rápida; o trabalho (IA, banco) roda logo depois.
  if (recados.length) after(() => Promise.all(recados.map(tratarComCuidado)));
  return new Response("ok");
}

async function tratarComCuidado(r: Recado) {
  try {
    await tratar(r);
  } catch (e) {
    await responder(r.de, `⚠️ Não consegui lançar: ${e instanceof Error ? e.message : String(e)}`).catch(() => {});
  }
}

function banco(): SupabaseClient {
  const url = env("NEXT_PUBLIC_SUPABASE_URL").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const chave = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !chave) throw new Error("Falta configurar a SUPABASE_SERVICE_ROLE_KEY na Vercel.");
  return createClient(url, chave, { auth: { persistSession: false } });
}

async function tratar(recado: Recado) {
  let r = recado;
  const quem = quemEnviou(r.de, lerPessoas(process.env.WHATSAPP_PESSOAS));
  if (!quem) return; // número desconhecido: nem responde
  const s = banco();

  // Guarda quando a pessoa escreveu (abre a janela de 24h para o relatório ir em texto livre).
  // Sem a atualização 0014 ainda, só não guarda.
  await s.from("whatsapp_contatos").upsert({ quem, telefone: r.de, ultima_mensagem: new Date().toISOString() });

  // A Meta às vezes manda o mesmo recado duas vezes.
  const repetido = await s.from("lancamentos").select("id").eq("whatsapp_id", r.id).limit(1);
  if (repetido.error) throw new Error("Falta rodar a atualização 0010_whatsapp.sql no Supabase.");
  if (repetido.data.length) return;

  // Áudio: transcreve, mostra o que entendeu e segue como se fosse texto digitado.
  if (r.tipo === "audio") {
    const texto = await transcrever(r.midiaId);
    if (!texto) return responder(r.de, "🎤 Não consegui entender o áudio. Pode mandar de novo ou escrever?");
    await responder(r.de, `🎤 Entendi: "${texto}"`);
    r = recadoDeTexto({ id: r.id, de: r.de }, texto.replace(/[.!?]+$/, ""));
  }

  const membro = await s.from("membros").select("user_id").eq("apelido", quem).limit(1);
  const criadoPor: string | null = membro.data?.[0]?.user_id ?? null;

  // Resposta à pergunta "Lançar mesmo assim?"
  if (r.tipo === "botao") return responderPendente(s, r.de, r.resposta);
  if (r.tipo === "acao") return acao(s, r.de, r.acao);
  if (r.tipo === "texto" && (ehSim(r.texto) || ehNao(r.texto))) {
    if (await responderPendente(s, r.de, ehSim(r.texto) ? "sim" : "nao", true)) return;
  }

  if (r.tipo === "vencidas") return responder(r.de, textoSemBaixa(contasSemBaixa(await carregarTudo(s), hojeEmCuiaba())));
  if (r.tipo === "baixa") {
    const feito = await darBaixa(s, r, quem);
    if (feito) return;
    // "paguei 200" sem lista que combine: segue como um lançamento normal
    r = { id: r.id, de: r.de, tipo: "texto", texto: `paguei ${r.quais === "todas" ? "todas" : r.quais.join(" ")}` };
  }
  if (r.tipo === "busca") return buscar(s, r.de, r.texto);
  if (r.tipo === "parcelas") return parcelas(s, r.de, r.texto);
  if (r.tipo === "relatorio") return responder(r.de, textoRelatorio(r.qual, await carregarTudo(s), hojeEmCuiaba()));
  if (r.tipo === "outro") return responder(r.de, "Por enquanto eu entendo texto, áudio, foto e PDF.\n\n" + AJUDA);
  if (r.tipo === "texto" && ehAjuda(r.texto)) return responder(r.de, AJUDA);
  if (r.tipo === "texto" && ehDesfazer(r.texto)) return desfazer(s, r.de, criadoPor);
  if (r.tipo === "texto" && ehCorrecao(r.texto)) return corrigirPorTexto(s, r.de, r.texto, criadoPor);

  const chaveIA = env("ANTHROPIC_API_KEY");
  if (!chaveIA) throw new Error("Falta configurar a ANTHROPIC_API_KEY na Vercel.");
  const cad = await carregarCadastros(s);
  const hoje = hojeEmCuiaba();
  const ctx: Contexto = {
    hoje,
    pessoas: ["Diego", "Jô"],
    contas: [...cad.contas.map((c) => `conta ${c.nome}`), ...cad.cartoes.map((c) => `cartão ${c.nome}`)],
    categorias: cad.categoriasDaCasa.map((c) => c.nome),
  };

  let leitura: Leitura;
  if (r.tipo === "texto") {
    leitura = await lerTexto(chaveIA, r.texto, ctx);
    if (leitura.valor <= 0) {
      return responder(r.de, "Não achei um valor nesse recado. Para ver como está o mês, mande *resumo*.\n\n" + AJUDA);
    }
  } else {
    const { bytes, tipo } = await baixarMidia(r.midiaId);
    leitura = await lerComprovante(chaveIA, Buffer.from(bytes).toString("base64"), tipo, ctx);
    if (leitura.valor <= 0) return responder(r.de, "Não achei um valor nesse arquivo. Ele é um comprovante?");
  }

  const registro = montarLancamento(leitura, quem, cad, { hoje, whatsappId: r.id, criadoPor });
  const final = r.tipo === "arquivo" ? leitura.final_cartao : null;

  // Parece já lançado? Pergunta antes (a compra pode ter sido feita duas vezes, então dá para lançar).
  const pergunta = await perguntaDeRepetido(s, registro, criadoPor);
  if (pergunta) {
    const guardado = await s
      .from("whatsapp_pendentes")
      .upsert({ telefone: r.de, registro: { ...registro, _final: final }, criado_em: new Date().toISOString() });
    if (!guardado.error) return perguntar(r.de, `⚠️ ${pergunta}`);
    // sem a atualização 0013 ainda: lança e só avisa
    return lancar(s, r.de, registro, cad, hoje, `⚠️ ${pergunta.replace(" Lançar mesmo assim?", "")} Se for repetido, toque em Desfazer.`, final);
  }
  await lancar(s, r.de, registro, cad, hoje, "", final);
}

/**
 * Dá baixa nas contas escolhidas da lista "vencidas" (mesma ordem do Calendário do app):
 * fatura vira paga; parcela e despesa fixa de negócio viram um lançamento, como no app.
 * Devolve false se algum número não estiver na lista.
 */
async function darBaixa(s: SupabaseClient, r: Extract<Recado, { tipo: "baixa" }>, quem: "diego" | "jo"): Promise<boolean> {
  const dados = await carregarTudo(s);
  const hoje = hojeEmCuiaba();
  const lista = contasSemBaixa(dados, hoje);
  if (r.quais !== "todas" && r.quais.some((n) => n > lista.length)) return false;
  if (!lista.length) {
    await responder(r.de, "👍 Nenhuma conta vencida sem baixa.");
    return true;
  }
  const escolhidas = r.quais === "todas" ? lista : r.quais.map((n) => lista[n - 1]);
  const membro = dados.membros.find((m) => m.apelido === quem);
  const contaDaPessoa = (dados.contas.find((k) => k.ativo && k.dono === quem) ?? dados.contas.find((k) => k.ativo))?.id ?? null;
  const feitas: string[] = [];
  for (const [i, c] of escolhidas.entries()) {
    let error: { message: string } | null = null;
    if (c.tipo === "fatura" && c.cartao) {
      ({ error } = await s
        .from("faturas_informadas")
        .upsert({ cartao_id: c.cartao.id, mes: chaveMes(c.mes), valor: c.valor, paga_em: hoje }, { onConflict: "cartao_id,mes" }));
    } else if (c.tipo === "parcela" && c.compromisso) {
      ({ error } = await s.from("lancamentos").insert({
        tipo: "saida", valor: c.valor, data: hoje, descricao: c.compromisso.nome, forma: "pix",
        conta_id: c.compromisso.conta_id ?? contaDaPessoa, cartao_id: null, parcelas: 1, fonte_id: null, categoria_id: null,
        de_quem: "casa", compromisso_id: c.compromisso.id, criado_por: membro?.user_id ?? null, whatsapp_id: `${r.id}:${i}`,
      }));
    } else if (c.tipo === "negocio" && c.modelo && c.negocio) {
      const m = c.modelo;
      ({ error } = await s.from("lancamentos").insert({
        tipo: "saida", valor: c.valor, data: hoje, descricao: m.descricao, forma: m.forma === "credito" ? "pix" : m.forma,
        conta_id: m.conta_id ?? contaDaPessoa, cartao_id: null, parcelas: 1, fonte_id: null, categoria_id: m.categoria_id,
        de_quem: m.de_quem, negocio_id: c.negocio.id, grupo: "fixa", criado_por: membro?.user_id ?? null, whatsapp_id: `${r.id}:${i}`,
      }));
    }
    if (error) throw new Error(`não consegui dar baixa em ${c.nome}: ${error.message}`);
    feitas.push(`• ${c.nome}: ${reais(c.valor)}`);
  }
  await responder(r.de, ["✅ Marquei como pagas:", ...feitas].join("\n"));
  return true;
}

type Cadastros = Awaited<ReturnType<typeof carregarCadastros>>;

async function lancar(
  s: SupabaseClient, para: string, registro: Partial<Lancamento>, cad: Cadastros, hoje: string, nota = "", final: string | null = null,
) {
  const { data, error } = await s.from("lancamentos").insert(registro).select("id").single();
  if (error) {
    if (error.code === "23505") return; // já lançado (recado repetido)
    throw new Error(error.message);
  }
  await confirmar(para, [nota, textoConfirmacao(registro, cad, hoje)].filter(Boolean).join("\n\n"), data.id, final);
}

/** Botões Corrigir / Desfazer, Lista de cartões e contas e as trocas escolhidas nela. */
async function acao(s: SupabaseClient, para: string, id: string) {
  const [qual, lancId, outro, final] = id.split(":");
  const achado = await s.from("lancamentos").select("*").eq("id", lancId).not("whatsapp_id", "is", null).limit(1);
  const lanc = achado.data?.[0] as Lancamento | undefined;
  if (!lanc) return responder(para, "Não achei mais esse lançamento. Ele pode ter sido apagado ou mudado no app.");

  if (qual === "desfazer") {
    const { error } = await s.from("lancamentos").delete().eq("id", lanc.id);
    if (error) throw new Error(error.message);
    return responder(para, `🗑️ Apaguei: ${reais(Number(lanc.valor))}${lanc.descricao ? ` · ${lanc.descricao}` : ""}`);
  }
  const cad = await carregarCadastros(s);
  if (qual === "corrigir") {
    const secoes = opcoesDeCorrecao(lanc.id, outro || null, lanc.tipo === "transferencia" ? { ...cad, cartoes: [] } : cad);
    return listar(
      para,
      [
        `Qual é o certo para ${reais(Number(lanc.valor))}${lanc.descricao ? ` · ${lanc.descricao}` : ""}?`,
        "Para mudar outra coisa, escreva por exemplo: *corrige valor 85*, *corrige categoria mercado* ou *corrige data 28/11*.",
      ].join("\n\n"),
      secoes,
    );
  }
  if (qual === "cartao") {
    if (!cad.cartoes.some((k) => k.id === outro)) return responder(para, "Não achei esse cartão.");
    await corrigir(s, para, lanc, { forma: "credito", cartao_id: outro, conta_id: null }, cad);
    if (final) {
      // aprende: da próxima vez, comprovante com esse final já cai neste cartão
      const { error } = await s.from("cartoes_finais").upsert({ final, cartao_id: outro });
      if (!error) await responder(para, `🧠 Guardei: cartão final ${final} é o ${cad.cartoes.find((k) => k.id === outro)?.nome}.`);
    }
    return;
  }
  if (qual === "conta") {
    if (!cad.contas.some((k) => k.id === outro)) return responder(para, "Não achei essa conta.");
    const forma = lanc.forma === "credito" ? "debito" : lanc.forma;
    return corrigir(s, para, lanc, { forma, conta_id: outro, cartao_id: null, parcelas: 1 }, cad);
  }
  return responder(para, AJUDA);
}

/** "corrige cartão nubank", "corrige valor 85"...: muda o último lançamento da pessoa pelo WhatsApp (24h). */
async function corrigirPorTexto(s: SupabaseClient, para: string, texto: string, criadoPor: string | null) {
  const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  let q = s.from("lancamentos").select("*").not("whatsapp_id", "is", null).gte("criado_em", desde);
  if (criadoPor) q = q.eq("criado_por", criadoPor);
  const { data } = await q.order("criado_em", { ascending: false }).limit(1);
  const lanc = data?.[0] as Lancamento | undefined;
  if (!lanc) return responder(para, "Não achei nada lançado por você pelo WhatsApp nas últimas 24 horas. Corrija no app, em Lançamentos.");
  const cad = await carregarCadastros(s);
  const muda = pedidoDeCorrecao(texto, lanc, cad, hojeEmCuiaba());
  if (!muda) {
    return responder(
      para,
      "Não entendi o que corrigir. Exemplos: *corrige cartão nubank*, *corrige pix sicredi*, *corrige valor 85*, *corrige categoria mercado*, *corrige data 28/11*.",
    );
  }
  await corrigir(s, para, lanc, muda, cad);
}

async function corrigir(s: SupabaseClient, para: string, lanc: Lancamento, muda: Partial<Lancamento>, cad: Cadastros) {
  const { error } = await s.from("lancamentos").update(muda).eq("id", lanc.id);
  if (error) throw new Error(error.message);
  const texto = textoConfirmacao({ ...lanc, ...muda }, cad, hojeEmCuiaba()).replace("✅ Lancei", "✏️ Corrigido");
  await confirmar(para, texto, lanc.id, null);
}

/** Procura um lançamento parecido feito nos últimos dias e monta a pergunta (ou null). */
async function perguntaDeRepetido(s: SupabaseClient, registro: Partial<Lancamento>, criadoPor: string | null) {
  if (!registro.tipo || !registro.valor || !registro.data) return null;
  const desde = new Date(Date.now() - DIAS_REPETIDO * 86400000).toISOString();
  const { data, error } = await s
    .from("lancamentos")
    .select("id, tipo, valor, data, descricao, criado_por, criado_em")
    .eq("valor", registro.valor)
    .gte("criado_em", desde);
  if (error || !data?.length) return null;
  const novo = { tipo: registro.tipo, valor: registro.valor, data: registro.data, descricao: registro.descricao ?? null };
  const achado = acharRepetido(novo, data as Lancamento[]);
  if (!achado) return null;
  let quem: string | null = null;
  if (achado.criado_por && achado.criado_por === criadoPor) quem = "Você";
  else if (achado.criado_por) {
    const m = await s.from("membros").select("nome").eq("user_id", achado.criado_por).limit(1);
    quem = m.data?.[0]?.nome ?? null;
  }
  return textoRepetido(achado, quem);
}

/**
 * Sim/Não para o lançamento que ficou esperando. Devolve false quando não havia nada esperando
 * (aí um "sim" digitado segue como recado normal, se `seguir` for true).
 */
async function responderPendente(s: SupabaseClient, para: string, resposta: "sim" | "nao", seguir = false): Promise<boolean> {
  const { data } = await s.from("whatsapp_pendentes").select("registro, criado_em").eq("telefone", para).limit(1);
  const pendente = data?.[0];
  const valido = pendente && Date.now() - Date.parse(pendente.criado_em) < 24 * 3600 * 1000;
  if (!valido) {
    if (seguir) return false;
    await responder(para, "Não tinha nada esperando resposta. Se quiser lançar, mande o gasto de novo.");
    return true;
  }
  await s.from("whatsapp_pendentes").delete().eq("telefone", para);
  const { _final, ...registro } = pendente.registro as Partial<Lancamento> & { _final?: string | null };
  if (resposta === "nao") {
    await responder(para, `👍 Ok, não lancei ${reais(Number(registro.valor))}${registro.descricao ? ` · ${registro.descricao}` : ""}.`);
    return true;
  }
  await lancar(s, para, registro, await carregarCadastros(s), hojeEmCuiaba(), "", _final ?? null);
  return true;
}

/** "busca 60 nubank 28/10": procura nos lançamentos (sem data, olha os últimos 12 meses). */
async function buscar(s: SupabaseClient, para: string, texto: string) {
  const hoje = hojeEmCuiaba();
  const [contas, cartoes, membros] = await Promise.all([
    s.from("contas").select("*"),
    s.from("cartoes").select("*"),
    s.from("membros").select("user_id, nome"),
  ]);
  const cad = { contas: (contas.data ?? []) as Conta[], cartoes: (cartoes.data ?? []) as Cartao[] };
  const b = pedidoDeBusca(texto, hoje, cad);
  if (!b) return responder(para, AJUDA);
  const de = b.de ?? new Date(Date.parse(hoje) - 365 * 86400000).toISOString().slice(0, 10);
  const data: Lancamento[] = [];
  for (let pag = 0; pag < 10; pag++) { // o Supabase devolve no máximo 1000 por vez
    let q = s.from("lancamentos").select("*").gte("data", de);
    if (b.ate) q = q.lte("data", b.ate);
    const r = await q.order("data", { ascending: false }).order("id").range(pag * 1000, pag * 1000 + 999);
    if (r.error) throw new Error(r.error.message);
    data.push(...((r.data ?? []) as Lancamento[]));
    if ((r.data ?? []).length < 1000) break;
  }
  const nomes = new Map(((membros.data ?? []) as { user_id: string; nome: string }[]).map((m) => [m.user_id, m.nome]));
  const quem = (l: Lancamento) => (l.criado_por ? nomes.get(l.criado_por) ?? "?" : "importado");
  await responder(para, textoBusca(b, filtrarBusca(data, b, cad), quem));
}

/** "parcelas mercado pago": compras no crédito com parcelas que ainda não venceram (olha 4 anos para trás). */
async function parcelas(s: SupabaseClient, para: string, texto: string) {
  const hoje = hojeEmCuiaba();
  const cartoes = ((await s.from("cartoes").select("*")).data ?? []) as Cartao[];
  const p = pedidoDeParcelas(texto, cartoes);
  const de = `${Number(hoje.slice(0, 4)) - 4}${hoje.slice(4)}`;
  const data: Lancamento[] = [];
  for (let pag = 0; pag < 10; pag++) {
    const r = await s.from("lancamentos").select("*").eq("forma", "credito").gt("parcelas", 1).gte("data", de)
      .order("data", { ascending: false }).order("id").range(pag * 1000, pag * 1000 + 999);
    if (r.error) throw new Error(r.error.message);
    data.push(...((r.data ?? []) as Lancamento[]));
    if ((r.data ?? []).length < 1000) break;
  }
  await responder(para, textoParcelas(p, parcelasEmAberto(data, cartoes, hoje, p)));
}

async function desfazer(s: SupabaseClient, para: string, criadoPor: string | null) {
  const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  let q = s.from("lancamentos").select("id, valor, descricao").not("whatsapp_id", "is", null).gte("criado_em", desde);
  if (criadoPor) q = q.eq("criado_por", criadoPor);
  const { data } = await q.order("criado_em", { ascending: false }).limit(1);
  const ultimo = data?.[0];
  if (!ultimo) return responder(para, "Não achei nada lançado por você pelo WhatsApp nas últimas 24 horas.");
  const { error } = await s.from("lancamentos").delete().eq("id", ultimo.id);
  if (error) throw new Error(error.message);
  await responder(para, `🗑️ Apaguei: ${reais(Number(ultimo.valor))}${ultimo.descricao ? ` · ${ultimo.descricao}` : ""}`);
}

async function carregarCadastros(s: SupabaseClient) {
  const desde = new Date(Date.now() - 180 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const [contas, cartoes, categorias, grupos, regras, lancamentos, finais] = await Promise.all([
    s.from("contas").select("*").order("nome"),
    s.from("cartoes").select("*").order("nome"),
    s.from("categorias").select("*").order("ordem").order("nome"),
    s.from("grupos").select("*"),
    s.from("regras_categoria").select("*"),
    s.from("lancamentos").select("tipo, descricao, categoria_id, negocio_id").eq("tipo", "saida").gte("data", desde).limit(3000),
    s.from("cartoes_finais").select("final, cartao_id"), // sem a atualização 0015 ainda, vem vazio
  ]);
  const gruposLista = (grupos.data ?? []) as GrupoCategoria[];
  const categoriasDaCasa = ((categorias.data ?? []) as Categoria[]).filter(
    (c) => !gruposLista.find((g) => g.id === c.grupo_id)?.negocio_id,
  );
  return {
    contas: (contas.data ?? []) as Conta[],
    cartoes: (cartoes.data ?? []) as Cartao[],
    categoriasDaCasa,
    regras: (regras.data ?? []) as RegraCategoria[],
    lancamentos: (lancamentos.data ?? []) as Lancamento[],
    finais: Object.fromEntries(((finais.data ?? []) as { final: string; cartao_id: string }[]).map((f) => [f.final, f.cartao_id])),
  };
}

async function baixarDaMeta(midiaId: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const token = env("WHATSAPP_TOKEN");
  const info = await fetch(`${GRAPH}/${midiaId}`, { headers: { Authorization: `Bearer ${token}` } }).then((x) => x.json());
  if (!info?.url) throw new Error("Não consegui baixar o arquivo do WhatsApp.");
  const arquivo = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
  if (!arquivo.ok) throw new Error("Não consegui baixar o arquivo do WhatsApp.");
  return { bytes: new Uint8Array(await arquivo.arrayBuffer()), mime: String(info.mime_type ?? "") };
}

/** Áudio do WhatsApp -> texto, pelo Whisper da Groq (em português). */
async function transcrever(midiaId: string): Promise<string> {
  const chave = env("GROQ_API_KEY");
  if (!chave) throw new Error("Falta configurar a GROQ_API_KEY na Vercel para eu entender áudios.");
  const { bytes, mime } = await baixarDaMeta(midiaId);
  const tipo = mime.split(";")[0].trim() || "audio/ogg";
  const ext = tipo.includes("mpeg") ? "mp3" : tipo.includes("mp4") || tipo.includes("aac") ? "m4a" : tipo.includes("amr") ? "amr" : "ogg";
  const form = new FormData();
  form.append("file", new Blob([bytes as BlobPart], { type: tipo }), `audio.${ext}`);
  form.append("model", "whisper-large-v3");
  form.append("language", "pt");
  form.append("prompt", promptDaTranscricao()); // ajuda a escrever certo os nomes da casa
  form.append("response_format", "json");
  form.append("temperature", "0");
  const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${chave}` },
    body: form,
  });
  if (!r.ok) {
    console.error("Groq não transcreveu:", r.status, await r.text().catch(() => ""));
    throw new Error(r.status === 401 ? "a GROQ_API_KEY na Vercel está errada." : "não consegui transcrever o áudio agora.");
  }
  const { text } = (await r.json()) as { text?: string };
  return String(text ?? "").trim();
}

async function baixarMidia(midiaId: string): Promise<{ bytes: Uint8Array; tipo: string }> {
  let { bytes } = await baixarDaMeta(midiaId);
  let tipo = tipoDoArquivo(bytes);
  if (tipo === "image/heic") {
    bytes = await heicParaJpeg(bytes);
    tipo = "image/jpeg";
  }
  if (!tipo || !TIPOS_ACEITOS.includes(tipo)) throw new Error("Envie uma foto (JPG ou PNG) ou um PDF.");
  return { bytes, tipo };
}

/** Pergunta com dois botões: Sim (lança) e Não (descarta). */
async function perguntar(para: string, texto: string) {
  const r = await fetch(`${GRAPH}/${env("WHATSAPP_NUMERO_ID")}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("WHATSAPP_TOKEN")}`, "content-type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: para,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: texto.slice(0, 1000) },
        action: {
          buttons: [
            { type: "reply", reply: { id: "sim", title: "Sim, lançar" } },
            { type: "reply", reply: { id: "nao", title: "Não" } },
          ],
        },
      },
    }),
  });
  // se os botões falharem, manda em texto (a pessoa responde "sim" ou "não")
  if (!r.ok) await responder(para, `${texto}\nResponda *sim* ou *não*.`);
}

/** Confirmação com os botões Corrigir e Desfazer (o id do lançamento vai no botão). */
async function confirmar(para: string, texto: string, lancId: string, final: string | null) {
  const ok = await enviar(para, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: texto.slice(0, 1000) },
      action: {
        buttons: [
          { type: "reply", reply: { id: `corrigir:${lancId}:${final ?? ""}`, title: "Corrigir" } },
          { type: "reply", reply: { id: `desfazer:${lancId}`, title: "Desfazer" } },
        ],
      },
    },
  });
  if (!ok) await responder(para, `${texto}\nErrou? Responda *corrige cartão nubank* (ou valor, categoria, data) ou *desfaz*.`);
}

/** Lista para escolher o cartão ou a conta certa. */
async function listar(para: string, texto: string, secoes: ReturnType<typeof opcoesDeCorrecao>) {
  if (!secoes.length) return responder(para, texto);
  const ok = await enviar(para, {
    type: "interactive",
    interactive: { type: "list", body: { text: texto.slice(0, 1000) }, action: { button: "Escolher", sections: secoes } },
  });
  if (!ok) await responder(para, `${texto}\n\nOu escreva *corrige cartão nubank* / *corrige pix sicredi*.`);
}

async function enviar(para: string, mensagem: Record<string, unknown>): Promise<boolean> {
  const r = await fetch(`${GRAPH}/${env("WHATSAPP_NUMERO_ID")}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("WHATSAPP_TOKEN")}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: para, ...mensagem }),
  });
  if (!r.ok) console.error("WhatsApp recusou a mensagem:", r.status, await r.text().catch(() => ""));
  return r.ok;
}

async function responder(para: string, texto: string) {
  const r = await fetch(`${GRAPH}/${env("WHATSAPP_NUMERO_ID")}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("WHATSAPP_TOKEN")}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: para, type: "text", text: { body: texto.slice(0, 4000) } }),
  });
  if (!r.ok) console.error("WhatsApp não enviou a resposta:", r.status, await r.text().catch(() => ""));
}
