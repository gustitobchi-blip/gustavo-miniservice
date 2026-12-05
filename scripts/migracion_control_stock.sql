-- ============================================================
-- CONTROL DE STOCK Y CÓDIGOS (Admin → Control de stock)
-- Ejecutar en Supabase → SQL Editor → New query → Run (se puede correr más de una vez)
--
-- Cada vez que la PC del súper manda PRODUCTO.csv, además de actualizar la
-- página, se guarda una copia completa del archivo TAL CUAL (con stock negativo
-- y con los códigos DISPO / NO DISPO), y se anota qué cambió:
--   stock_sistema      → cómo está cada código según el último archivo
--   stock_movimientos  → cada cambio de stock / código liberado / código reusado
--   stock_resumen      → una fila por día con los totales (para ver el avance)
-- Si el archivo es el mismo de la vez anterior (sin cambios), NO se anota un
-- día nuevo: así no parece que hay datos de hoy cuando son de ayer.
-- No hace falta cambiar nada en la PC del súper.
-- ============================================================

-- 1. Tablas (solo las lee el panel admin desde el servidor: sin permisos públicos)
create table if not exists public.stock_sistema (
  codigo            text primary key,
  descripcion       text,
  precio            numeric,
  stock             numeric not null default 0,      -- tal cual el sistema (con negativos)
  libre             boolean not null default false,  -- DISPO / NO DISPO
  ultimo_movimiento timestamptz not null default now(), -- última vez que cambió el stock
  negativo_desde    timestamptz,                     -- desde cuándo está en negativo
  visto_desde       timestamptz not null default now(),
  actualizado_en    timestamptz not null default now()
);

create table if not exists public.stock_movimientos (
  id            bigint generated always as identity primary key,
  fecha         timestamptz not null default now(),
  codigo        text not null,
  descripcion   text,
  tipo          text not null,        -- stock | liberado | reusado | nuevo | quitado
  stock_antes   numeric,
  stock_despues numeric,
  diferencia    numeric generated always as (stock_despues - stock_antes) stored
);
create index if not exists stock_movimientos_fecha_idx  on public.stock_movimientos (fecha desc);
create index if not exists stock_movimientos_codigo_idx on public.stock_movimientos (codigo, fecha desc);

create table if not exists public.stock_resumen (
  fecha              date primary key,  -- día (hora de Argentina) en que llegó el archivo
  total              int,
  activos            int,   -- códigos con producto (no DISPO)
  libres             int,   -- DISPO / NO DISPO
  negativos          int,   -- activos con stock < 0
  en_cero            int,
  con_stock          int,
  pasaron_a_negativo int,   -- ese día
  corregidos         int,   -- ese día: estaban en negativo y quedaron en 0 o más
  liberados          int,
  reusados           int,
  cambios_stock      int,
  nota               text,
  actualizado_en     timestamptz not null default now()
);

alter table public.stock_sistema     enable row level security;
alter table public.stock_movimientos enable row level security;
alter table public.stock_resumen     enable row level security;

-- Punto de partida para el gráfico: el archivo del 12/11, antes del trabajo de campo.
insert into public.stock_resumen (fecha, total, activos, libres, negativos, en_cero, con_stock, nota)
values ('2026-11-12', 6372, 6337, 35, 930, 1779, 3628, 'Archivo del 12/11, antes del trabajo de campo')
on conflict (fecha) do nothing;

-- 2. Registrar un archivo (la llama sync_precios_stock; nadie más puede)
create or replace function public.registrar_control_stock(p_datos jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ahora   timestamptz := now();
  v_dia     date := (now() at time zone 'America/Argentina/Buenos_Aires')::date;
  v_desde   timestamptz;
  v_hasta   timestamptz;
  v_primera boolean;
  v_cambios int := 0;
begin
  create temp table _ctrl_datos on commit drop as
    select distinct on (codigo) codigo, descripcion, precio, stock
    from (
      select trim(x->>'codigo')                  as codigo,
             nullif(trim(x->>'descripcion'), '') as descripcion,
             (x->>'precio')::numeric             as precio,
             (x->>'stock')::numeric              as stock
      from jsonb_array_elements(p_datos) x
    ) t
    where codigo is not null and codigo <> '' and precio is not null and stock is not null;

  select not exists (select 1 from stock_sistema) into v_primera;

  -- La primera vez solo se guarda la foto inicial: no hay "antes" para comparar.
  if not v_primera then
    insert into stock_movimientos (fecha, codigo, descripcion, tipo, stock_antes, stock_despues)
    select v_ahora, d.codigo, coalesce(d.descripcion, s.descripcion),
           case when es_dispo(coalesce(d.descripcion, s.descripcion)) and not s.libre then 'liberado'
                when not es_dispo(coalesce(d.descripcion, s.descripcion)) and s.libre then 'reusado'
                else 'stock' end,
           s.stock, d.stock
      from _ctrl_datos d join stock_sistema s on s.codigo = d.codigo
     where s.stock is distinct from d.stock
        or s.libre is distinct from es_dispo(coalesce(d.descripcion, s.descripcion));

    insert into stock_movimientos (fecha, codigo, descripcion, tipo, stock_antes, stock_despues)
    select v_ahora, d.codigo, d.descripcion, 'nuevo', null, d.stock
      from _ctrl_datos d
     where not exists (select 1 from stock_sistema s where s.codigo = d.codigo);

    insert into stock_movimientos (fecha, codigo, descripcion, tipo, stock_antes, stock_despues)
    select v_ahora, s.codigo, s.descripcion, 'quitado', s.stock, null
      from stock_sistema s
     where not exists (select 1 from _ctrl_datos d where d.codigo = s.codigo);

    select count(*) into v_cambios from stock_movimientos where fecha = v_ahora;
  end if;

  insert into stock_sistema (codigo, descripcion, precio, stock, libre,
                             ultimo_movimiento, negativo_desde, visto_desde, actualizado_en)
  select d.codigo, d.descripcion, d.precio, d.stock, es_dispo(d.descripcion),
         v_ahora, case when d.stock < 0 then v_ahora end, v_ahora, v_ahora
    from _ctrl_datos d
  on conflict (codigo) do update set
    descripcion       = coalesce(excluded.descripcion, stock_sistema.descripcion),
    precio            = excluded.precio,
    stock             = excluded.stock,
    libre             = es_dispo(coalesce(excluded.descripcion, stock_sistema.descripcion)),
    ultimo_movimiento = case when stock_sistema.stock is distinct from excluded.stock
                             then v_ahora else stock_sistema.ultimo_movimiento end,
    negativo_desde    = case when excluded.stock >= 0 then null
                             when stock_sistema.stock < 0 then coalesce(stock_sistema.negativo_desde, v_ahora)
                             else v_ahora end,
    actualizado_en    = v_ahora;

  -- Un código que ya no viene en el archivo deja de contarse (quedó anotado arriba).
  -- (sync_precios_stock ya rechazó archivos cortados, de menos de 5000 filas.)
  delete from stock_sistema s
   where not exists (select 1 from _ctrl_datos d where d.codigo = s.codigo);

  -- Resumen del día, solo si el archivo trajo algo distinto.
  if v_primera or v_cambios > 0 then
    v_desde := v_dia::timestamp at time zone 'America/Argentina/Buenos_Aires';
    v_hasta := (v_dia + 1)::timestamp at time zone 'America/Argentina/Buenos_Aires';

    insert into stock_resumen (fecha, total, activos, libres, negativos, en_cero, con_stock,
                               pasaron_a_negativo, corregidos, liberados, reusados, cambios_stock,
                               actualizado_en)
    select v_dia, t.total, t.activos, t.libres, t.negativos, t.en_cero, t.con_stock,
           m.pasaron_a_negativo, m.corregidos, m.liberados, m.reusados, m.cambios_stock, v_ahora
      from (select count(*)                                          as total,
                   count(*) filter (where not libre)                 as activos,
                   count(*) filter (where libre)                     as libres,
                   count(*) filter (where not libre and stock < 0)   as negativos,
                   count(*) filter (where not libre and stock = 0)   as en_cero,
                   count(*) filter (where not libre and stock > 0)   as con_stock
              from stock_sistema) t,
           (select count(*) filter (where tipo = 'stock' and stock_antes >= 0 and stock_despues < 0) as pasaron_a_negativo,
                   count(*) filter (where tipo = 'stock' and stock_antes < 0 and stock_despues >= 0) as corregidos,
                   count(*) filter (where tipo = 'liberado')                                         as liberados,
                   count(*) filter (where tipo = 'reusado')                                          as reusados,
                   count(*) filter (where tipo = 'stock')                                            as cambios_stock
              from stock_movimientos
             where fecha >= v_desde and fecha < v_hasta) m
    on conflict (fecha) do update set
      total = excluded.total, activos = excluded.activos, libres = excluded.libres,
      negativos = excluded.negativos, en_cero = excluded.en_cero, con_stock = excluded.con_stock,
      pasaron_a_negativo = excluded.pasaron_a_negativo, corregidos = excluded.corregidos,
      liberados = excluded.liberados, reusados = excluded.reusados,
      cambios_stock = excluded.cambios_stock, actualizado_en = excluded.actualizado_en;
  end if;

  -- Más de un año de movimientos no hace falta.
  delete from stock_movimientos where fecha < now() - interval '400 days';
end;
$$;

-- Que nadie la pueda llamar desde afuera (la usa solo la sincronización).
revoke execute on function public.registrar_control_stock(jsonb) from public, anon, authenticated;

-- 3. La sincronización, igual que antes + el paso de control de stock al final.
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

  -- Control de stock: copia completa del archivo, con negativos y códigos libres.
  -- Si algo falla acá, la actualización de la página sigue igual.
  if not p_simular then
    begin
      perform registrar_control_stock(p_datos);
    exception when others then
      raise warning 'control de stock: %', sqlerrm;
    end;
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
