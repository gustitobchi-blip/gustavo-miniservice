-- ============================================================
-- CATÁLOGO COMPLETO: todos los productos del sistema del súper en la base,
-- pero en la página sólo los publicados.
-- Ejecutar en Supabase → SQL Editor → New query → Run (se puede correr más de una vez)
--
-- Qué cambia en la sincronización (sync_precios_stock):
--   1. Los códigos nuevos del CSV se agregan a la base FUERA de la página
--      (publicado = false). Nunca se publica nada solo.
--   2. Si el sistema del súper cambió la descripción de un producto publicado
--      (otro tamaño, otro producto con el mismo código), se actualiza la
--      descripción interna y el producto queda marcado "para revisar" en el
--      panel. La descripción web y la foto no se tocan.
--   3. Si un código pasó a DISPO / NO DISPO (quedó libre), se saca de la página,
--      se borran su descripción web y su foto (se guardan en datos_anteriores)
--      y, si estaba publicado, queda "para revisar". Así, cuando ese código se
--      use para otro producto, no arrastra la foto ni el nombre del anterior.
-- Si la PC del súper todavía usa el script viejo (no manda descripciones),
-- sólo se actualizan precio y stock, como hasta ahora.
-- ============================================================

-- 1. Columnas para "revisar"
alter table public.productos
  add column if not exists revisar          text,
  add column if not exists revisar_desde    timestamptz,
  add column if not exists datos_anteriores jsonb;

-- Un código, un producto (hoy no hay repetidos; esto lo garantiza).
create unique index if not exists productos_codigo_unico on public.productos (codigo);

create index if not exists productos_revisar_idx on public.productos (revisar_desde)
  where revisar is not null;

-- 2. ¿La descripción del CSV es un código libre?
create or replace function public.es_dispo(d text)
returns boolean
language sql
immutable
as $$
  select coalesce(upper(trim(d)) ~ '^(NO\s+)?DISPO\M', false);  -- \M: palabra entera (no "DISPOSITIVO")
$$;

-- Para comparar descripciones sin que cuenten espacios de más o mayúsculas.
create or replace function public.desc_normalizada(d text)
returns text
language sql
immutable
as $$
  select upper(regexp_replace(trim(coalesce(d, '')), '\s+', ' ', 'g'));
$$;

-- 3. La sincronización
create or replace function sync_precios_stock(
  p_token    text,
  p_datos    jsonb,            -- [{"codigo":"154","descripcion":"QUESO ...","precio":1000,"stock":-3}, ...]
  p_simular  boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token        text;
  v_recibidas    int;
  v_publicados   int;
  v_coinciden    int;
  v_a_cambiar    int;
  v_actualizados int := 0;
  v_sin_cambios  int;
  v_faltantes    int;
  v_con_desc     boolean;
  v_nuevos       int := 0;
  v_liberados    int := 0;
  v_ocultados    int := 0;
  v_cambiadas    int := 0;
  v_msg          text;
begin
  select valor into v_token from sync_config where clave = 'token';
  if v_token is null or p_token is distinct from v_token then
    raise exception 'token invalido';
  end if;

  if p_datos is null or jsonb_typeof(p_datos) <> 'array' then
    raise exception 'datos invalidos';
  end if;
  v_recibidas := jsonb_array_length(p_datos);

  -- Freno 1: un archivo cortado o vacío no debe tocar nada.
  if v_recibidas < 5000 then
    v_msg := 'Archivo con pocas filas (' || v_recibidas || '). No se actualizó nada.';
    insert into sync_log (ok, simulacion, mensaje, filas_recibidas) values (false, p_simular, v_msg, v_recibidas);
    return jsonb_build_object('ok', false, 'mensaje', v_msg);
  end if;

  create temp table _sync_datos on commit drop as
    select distinct on (codigo) codigo, descripcion, precio, greatest(stock, 0) as stock
    from (
      select trim(x->>'codigo')                     as codigo,
             nullif(trim(x->>'descripcion'), '')    as descripcion,
             (x->>'precio')::numeric                as precio,
             (x->>'stock')::numeric                 as stock
      from jsonb_array_elements(p_datos) x
    ) t
    where codigo is not null and codigo <> '' and precio is not null and stock is not null;

  select count(*) into v_publicados from productos where publicado;
  select count(*) into v_coinciden
    from productos p join _sync_datos d on d.codigo = p.codigo
    where p.publicado;

  -- Freno 2: si casi no coinciden los códigos, es otro archivo (o de otro negocio).
  if v_publicados > 0 and v_coinciden < v_publicados * 0.8 then
    v_msg := 'Solo coinciden ' || v_coinciden || ' de ' || v_publicados
             || ' productos publicados. No se actualizó nada.';
    insert into sync_log (ok, simulacion, mensaje, filas_recibidas, no_publicados)
      values (false, p_simular, v_msg, v_recibidas, v_publicados - v_coinciden);
    return jsonb_build_object('ok', false, 'mensaje', v_msg);
  end if;

  -- ¿El script de la PC ya manda las descripciones?
  select exists (select 1 from _sync_datos where descripcion is not null) into v_con_desc;

  if v_con_desc then
    -- a) Códigos nuevos (no libres) que todavía no están en la base.
    select count(*) into v_nuevos
      from _sync_datos d
     where d.descripcion is not null and not es_dispo(d.descripcion)
       and not exists (select 1 from productos p where p.codigo = d.codigo);

    -- b) Códigos que quedaron libres (DISPO).
    select count(*), count(*) filter (where p.publicado) into v_liberados, v_ocultados
      from productos p join _sync_datos d on d.codigo = p.codigo
     where es_dispo(d.descripcion) and not es_dispo(p.descripcion) and not p.carga_manual;

    -- c) Productos publicados a los que el súper les cambió la descripción.
    select count(*) into v_cambiadas
      from productos p join _sync_datos d on d.codigo = p.codigo
     where d.descripcion is not null and not es_dispo(d.descripcion) and not es_dispo(p.descripcion)
       and desc_normalizada(p.descripcion) <> desc_normalizada(d.descripcion)
       and p.publicado and not p.carga_manual;

    if not p_simular then
      insert into productos (codigo, descripcion, precio, stock, activo, publicado, carga_manual, categoria)
        select d.codigo, d.descripcion, d.precio, d.stock, d.precio > 0, false, false, null
          from _sync_datos d
         where d.descripcion is not null and not es_dispo(d.descripcion)
           and not exists (select 1 from productos p where p.codigo = d.codigo)
        on conflict (codigo) do nothing;

      update productos p
         set datos_anteriores = jsonb_build_object(
               'descripcion', p.descripcion, 'descripcion_web', p.descripcion_web,
               'foto_url', p.foto_url, 'categoria', p.categoria,
               'publicado', p.publicado, 'fecha', now()),
             revisar       = case when p.publicado
                                  then 'El código quedó libre (DISPO) en el sistema del súper y se sacó de la página.'
                                  else p.revisar end,
             revisar_desde = case when p.publicado then now() else p.revisar_desde end,
             descripcion     = d.descripcion,
             descripcion_web = null,
             foto_url        = null,
             cod_barra       = null,
             oferta          = false,
             destacado       = false,
             precio_anterior = null,
             publicado       = false,
             actualizado_en  = now()
        from _sync_datos d
       where p.codigo = d.codigo
         and es_dispo(d.descripcion) and not es_dispo(p.descripcion) and not p.carga_manual;

      update productos p
         set datos_anteriores = case
               when p.publicado and p.revisar is null then jsonb_build_object(
                 'descripcion', p.descripcion, 'descripcion_web', p.descripcion_web,
                 'foto_url', p.foto_url, 'categoria', p.categoria,
                 'publicado', p.publicado, 'fecha', now())
               else p.datos_anteriores end,
             revisar = case
               when p.publicado and p.revisar is null and not es_dispo(p.descripcion)
                 then 'El sistema del súper cambió la descripción de este producto.'
               else p.revisar end,
             revisar_desde = case
               when p.publicado and p.revisar is null and not es_dispo(p.descripcion) then now()
               else p.revisar_desde end,
             descripcion    = d.descripcion,
             actualizado_en = now()
        from _sync_datos d
       where p.codigo = d.codigo
         and d.descripcion is not null and not es_dispo(d.descripcion)
         and desc_normalizada(p.descripcion) <> desc_normalizada(d.descripcion)
         and not p.carga_manual;
    end if;
  end if;

  -- Precio, stock y disponibilidad (un código libre nunca está disponible).
  select count(*) into v_a_cambiar
    from productos p join _sync_datos d on d.codigo = p.codigo
    where p.precio is distinct from d.precio
       or p.stock  is distinct from d.stock
       or p.activo is distinct from (d.precio > 0 and not es_dispo(d.descripcion));

  select count(*) into v_sin_cambios
    from productos p join _sync_datos d on d.codigo = p.codigo;
  v_sin_cambios := v_sin_cambios - v_a_cambiar;

  v_faltantes := v_publicados - v_coinciden;

  if not p_simular then
    update productos p
       set precio = d.precio,
           stock  = d.stock,
           activo = d.precio > 0 and not es_dispo(d.descripcion)
      from _sync_datos d
     where p.codigo = d.codigo
       and (p.precio is distinct from d.precio
         or p.stock  is distinct from d.stock
         or p.activo is distinct from (d.precio > 0 and not es_dispo(d.descripcion)));
    get diagnostics v_actualizados = row_count;
  end if;

  v_msg := case when p_simular
                then 'Simulación: se actualizarían ' || v_a_cambiar || ' productos.'
                else 'Actualizados ' || v_actualizados || ' productos.' end;
  if v_nuevos > 0 then
    v_msg := v_msg || ' Nuevos en la base (fuera de la página): ' || v_nuevos || '.';
  end if;
  if v_cambiadas > 0 then
    v_msg := v_msg || ' Publicados con descripción cambiada (para revisar): ' || v_cambiadas || '.';
  end if;
  if v_liberados > 0 then
    v_msg := v_msg || ' Códigos que quedaron libres (DISPO): ' || v_liberados
             || case when v_ocultados > 0 then ', ' || v_ocultados || ' se sacaron de la página' else '' end || '.';
  end if;
  if v_faltantes > 0 then
    v_msg := v_msg || ' Publicados que no vinieron en el archivo: ' || v_faltantes || '.';
  end if;

  insert into sync_log (ok, simulacion, mensaje, filas_recibidas, actualizados, sin_cambios, no_publicados)
    values (true, p_simular, v_msg, v_recibidas, case when p_simular then v_a_cambiar else v_actualizados end,
            v_sin_cambios, v_faltantes);

  return jsonb_build_object(
    'ok', true, 'simulacion', p_simular, 'mensaje', v_msg,
    'filas_recibidas', v_recibidas, 'actualizados', case when p_simular then v_a_cambiar else v_actualizados end,
    'sin_cambios', v_sin_cambios, 'publicados_faltantes', v_faltantes,
    'nuevos', v_nuevos, 'descripciones_cambiadas', v_cambiadas,
    'liberados', v_liberados, 'ocultados', v_ocultados
  );
end;
$$;

grant execute on function sync_precios_stock(text, jsonb, boolean) to anon, authenticated;
