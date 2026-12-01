-- Atualização 0015: corrigir lançamento pelo WhatsApp e aprender o cartão pelo final do número.
-- Cole no SQL Editor do Supabase e clique em "Run". Pode rodar mais de uma vez.

-- Final do cartão (4 últimos dígitos que aparecem no comprovante) -> qual cartão é.
-- O WhatsApp e a tela Lançar guardam aqui quando alguém corrige o cartão de um comprovante.
create table if not exists cartoes_finais (
  final text primary key,
  cartao_id uuid not null references cartoes (id) on delete cascade,
  criado_em timestamptz not null default now()
);
alter table cartoes_finais enable row level security;
drop policy if exists "so membros" on cartoes_finais;
create policy "so membros" on cartoes_finais for all using (eh_membro()) with check (eh_membro());

-- Final que já sabemos: 7557 = Nubank.
insert into cartoes_finais (final, cartao_id)
select '7557', id from cartoes where nome ilike '%nubank%' and ativo order by nome limit 1
on conflict (final) do nothing;
