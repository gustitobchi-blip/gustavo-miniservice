-- Ajuste: "DISPO" como palabra entera (que un producto "DISPOSITIVO ..." no cuente como código libre).
create or replace function public.es_dispo(d text)
returns boolean
language sql
immutable
as $$
  select coalesce(upper(trim(d)) ~ '^(NO\s+)?DISPO\M', false);
$$;
