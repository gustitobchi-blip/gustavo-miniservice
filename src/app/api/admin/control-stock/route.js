import { createAdminClient } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';

const PAGINA = 1000; // Supabase devuelve como mucho 1000 filas por pedido.
const MAXIMO = 10000;

/** Trae todas las filas de una consulta, de a 1000. */
async function traerTodo(armarConsulta) {
  const filas = [];
  for (let desde = 0; desde < MAXIMO; desde += PAGINA) {
    const { data, error } = await armarConsulta().range(desde, desde + PAGINA - 1);
    if (error) throw error;
    filas.push(...(data || []));
    if (!data || data.length < PAGINA) break;
  }
  return filas;
}

const entero = (valor, porDefecto, min, max) => {
  const n = parseInt(valor, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : porDefecto;
};

const haceDias = dias => new Date(Date.now() - dias * 86400000).toISOString();

/**
 * Control de stock y códigos: copia del último PRODUCTO.csv tal cual (con
 * negativos y DISPO), los cambios de los últimos días y el resumen diario.
 * Las tablas no tienen permisos públicos: se leen acá, solo para admins.
 *
 * Parámetros: dias (ventana para saltos y pasados a negativo), umbral (unidades
 * de un salto), quieto (días sin movimiento).
 */
export async function GET(request) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return Response.json({ error: 'Sin sesión' }, { status: 401 });

  const admin = createAdminClient();

  const { data: { user } = {}, error: errUser } = await admin.auth.getUser(token);
  if (errUser || !user) return Response.json({ error: 'Sin sesión' }, { status: 401 });

  const { data: cliente } = await admin.from('clientes').select('rol').eq('id', user.id).maybeSingle();
  if (cliente?.rol !== 'admin') return Response.json({ error: 'Sin permiso' }, { status: 403 });

  const params = new URL(request.url).searchParams;
  const dias   = entero(params.get('dias'), 7, 1, 90);
  const umbral = entero(params.get('umbral'), 50, 1, 100000);
  const quieto = entero(params.get('quieto'), 30, 1, 365);

  const CAMPOS = 'codigo, descripcion, precio, stock, ultimo_movimiento, negativo_desde';

  try {
    const [resumen, negativos, libres, quietos, saltos, aNegativo, inicio] = await Promise.all([
      traerTodo(() => admin.from('stock_resumen').select('*').order('fecha')),

      traerTodo(() => admin.from('stock_sistema').select(CAMPOS)
        .eq('libre', false).lt('stock', 0).order('stock').order('codigo')),

      traerTodo(() => admin.from('stock_sistema').select('codigo, descripcion, precio, stock, actualizado_en')
        .eq('libre', true).order('codigo')),

      traerTodo(() => admin.from('stock_sistema').select(CAMPOS)
        .eq('libre', false).gt('stock', 0).lt('ultimo_movimiento', haceDias(quieto))
        .order('ultimo_movimiento').order('codigo')),

      traerTodo(() => admin.from('stock_movimientos')
        .select('id, fecha, codigo, descripcion, stock_antes, stock_despues, diferencia')
        .eq('tipo', 'stock').gte('fecha', haceDias(dias))
        .or(`diferencia.gte.${umbral},diferencia.lte.${-umbral}`)
        .order('fecha', { ascending: false })),

      traerTodo(() => admin.from('stock_movimientos')
        .select('id, fecha, codigo, descripcion, stock_antes, stock_despues, diferencia')
        .eq('tipo', 'stock').gte('fecha', haceDias(dias))
        .gte('stock_antes', 0).lt('stock_despues', 0)
        .order('fecha', { ascending: false })),

      // Desde cuándo hay datos (para saber si "sin movimiento" ya dice algo).
      admin.from('stock_sistema').select('visto_desde, actualizado_en')
        .order('visto_desde').limit(1).maybeSingle(),
    ]);

    const { data: ultima } = await admin.from('stock_sistema').select('actualizado_en')
      .order('actualizado_en', { ascending: false }).limit(1).maybeSingle();

    return Response.json({
      parametros: { dias, umbral, quieto },
      controlDesde: inicio.data?.visto_desde ?? null,
      ultimaLectura: ultima?.actualizado_en ?? null,
      resumen, negativos, libres, quietos, saltos, aNegativo,
    });
  } catch (error) {
    // 42P01: la tabla no existe → todavía no se corrió migracion_control_stock.sql
    if (error?.code === '42P01' || /does not exist|schema cache/i.test(error?.message || '')) {
      return Response.json({ sinInstalar: true });
    }
    return Response.json({ error: 'No se pudo leer el control de stock' }, { status: 500 });
  }
}
