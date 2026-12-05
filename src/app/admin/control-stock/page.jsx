'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft, AlertTriangle, Search, Download, Info, FileText, ClipboardList,
} from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { formatPrecio } from '@/lib/productos';
import GraficoDiario from '@/components/admin/GraficoDiario';

/* ─── formato ─────────────────────────────────────────────────── */
const ZONA = 'America/Argentina/Buenos_Aires';

/** "vie 04/12 17:15", en hora de Argentina. */
function fechaHora(iso) {
  if (!iso) return '—';
  const partes = Object.fromEntries(new Intl.DateTimeFormat('es-AR', {
    weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', timeZone: ZONA,
  }).formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  return `${partes.weekday.replace('.', '')} ${partes.day}/${partes.month} ${partes.hour}:${partes.minute}`;
}

const diaCorto = dia => { const [, m, d] = dia.split('-'); return `${d}/${m}`; };
const cant = n => (n == null ? '—' : Number(n).toLocaleString('es-AR', { maximumFractionDigits: 3 }));
const diasDesde = iso => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : null);
const porCodigo = (a, b) => Number(a.codigo) - Number(b.codigo);

/** Descarga una lista como CSV que Excel abre bien (punto y coma, con tildes). */
function descargar(nombre, columnas, filas, ctx) {
  const celda = v => {
    if (v == null) return '';
    const s = typeof v === 'number' ? String(v).replace('.', ',') : String(v);
    return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const texto = [columnas.map(c => c.titulo), ...filas.map(f => columnas.map(c => c.valor(f, ctx)))]
    .map(fila => fila.map(celda).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + texto], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `${nombre}.csv` });
  a.click();
  URL.revokeObjectURL(url);
}

/* ─── pestañas ────────────────────────────────────────────────── */
const PESTANAS = [
  { id: 'negativos', titulo: 'En negativo' },
  { id: 'aNegativo', titulo: 'Pasaron a negativo' },
  { id: 'saltos',    titulo: 'Saltos grandes' },
  { id: 'quietos',   titulo: 'Sin movimiento' },
  { id: 'libres',    titulo: 'Códigos libres' },
];

const COLUMNAS = {
  negativos: [
    { titulo: 'Código', valor: f => f.codigo },
    { titulo: 'Descripción', valor: f => f.descripcion },
    { titulo: 'Stock', valor: f => Number(f.stock), num: true },
    // Los que ya estaban en negativo cuando empezó el control: "desde el X o antes".
    { titulo: 'En negativo desde', valor: (f, ctx) => {
      if (!f.negativo_desde) return '';
      const dia = new Date(f.negativo_desde).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', timeZone: ZONA });
      const desdeElInicio = ctx?.controlDesde && new Date(f.negativo_desde) - new Date(ctx.controlDesde) < 3600000;
      return desdeElInicio ? `${dia} o antes` : dia;
    } },
  ],
  aNegativo: [
    { titulo: 'Fecha', valor: f => fechaHora(f.fecha) },
    { titulo: 'Código', valor: f => f.codigo },
    { titulo: 'Descripción', valor: f => f.descripcion },
    { titulo: 'Antes', valor: f => Number(f.stock_antes), num: true },
    { titulo: 'Después', valor: f => Number(f.stock_despues), num: true },
  ],
  saltos: [
    { titulo: 'Fecha', valor: f => fechaHora(f.fecha) },
    { titulo: 'Código', valor: f => f.codigo },
    { titulo: 'Descripción', valor: f => f.descripcion },
    { titulo: 'Antes', valor: f => Number(f.stock_antes), num: true },
    { titulo: 'Después', valor: f => Number(f.stock_despues), num: true },
    { titulo: 'Diferencia', valor: f => Number(f.diferencia), num: true, signo: true },
  ],
  quietos: [
    { titulo: 'Código', valor: f => f.codigo },
    { titulo: 'Descripción', valor: f => f.descripcion },
    { titulo: 'Stock', valor: f => Number(f.stock), num: true },
    { titulo: 'Último movimiento', valor: f => fechaHora(f.ultimo_movimiento) },
  ],
  libres: [
    { titulo: 'Código', valor: f => f.codigo },
    { titulo: 'Descripción', valor: f => f.descripcion },
    { titulo: 'Stock', valor: f => Number(f.stock), num: true },
    { titulo: 'Precio', valor: f => Number(f.precio), num: true, precio: true },
  ],
};

const EXPLICACION = {
  negativos: 'Productos que el sistema del súper tiene en negativo: se vendió más de lo que figura cargado. Son los primeros para contar en la góndola.',
  aNegativo: 'Productos que estaban en 0 o más y quedaron en negativo en los últimos días. Es la señal de que el stock se empieza a ir de las manos.',
  saltos: 'Productos cuyo stock subió o bajó mucho de golpe entre un archivo y el siguiente. Puede ser mercadería que entró, un recuento, o una carga mal hecha.',
  quietos: 'Productos con stock que no cambió ni una vez en todo ese tiempo. Puede que no estén en la góndola o que el número esté mal.',
  libres: 'Códigos marcados DISPO o NO DISPO en el sistema del súper: están libres para dar de alta productos nuevos.',
};

const VISIBLES = 200;

export default function ControlStockPage() {
  const router = useRouter();
  const [datos, setDatos] = useState(null);
  const [estado, setEstado] = useState('cargando'); // cargando | listo | sin_instalar | error
  const [pestana, setPestana] = useState('negativos');
  const [busqueda, setBusqueda] = useState('');
  const [mostrar, setMostrar] = useState(VISIBLES);
  const [dias, setDias] = useState(7);
  const [umbral, setUmbral] = useState(50);
  const [quieto, setQuieto] = useState(30);

  const cargar = useCallback(async () => {
    const { data: { session } } = await createClient().auth.getSession();
    if (!session) { router.push('/cuenta/login?next=/admin/control-stock'); return; }
    try {
      const res = await fetch(`/api/admin/control-stock?dias=${dias}&umbral=${umbral}&quieto=${quieto}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) throw new Error(String(res.status));
      const json = await res.json();
      if (json.sinInstalar) { setEstado('sin_instalar'); return; }
      setDatos(json);
      setEstado('listo');
    } catch {
      setEstado('error');
    }
  }, [router, dias, umbral, quieto]);

  useEffect(() => { cargar(); }, [cargar]);
  useEffect(() => { setMostrar(VISIBLES); }, [pestana, busqueda]);

  // Resumen: último día con datos y el anterior, para comparar.
  const resumen = useMemo(() => datos?.resumen || [], [datos]);
  const hoy = resumen[resumen.length - 1];
  const anterior = resumen[resumen.length - 2];

  const listas = useMemo(() => {
    if (!datos) return {};
    return {
      negativos: datos.negativos,
      aNegativo: datos.aNegativo,
      saltos:    datos.saltos,
      quietos:   datos.quietos,
      libres:    [...datos.libres].sort(porCodigo),
    };
  }, [datos]);

  const filtradas = useMemo(() => {
    const lista = listas[pestana] || [];
    const q = busqueda.trim().toUpperCase();
    if (!q) return lista;
    return lista.filter(f => f.codigo === q || (f.descripcion || '').toUpperCase().includes(q));
  }, [listas, pestana, busqueda]);

  // Códigos libres a los que les quedó stock: no deberían tener (el precio suele quedar, no molesta).
  const libresRaros = useMemo(
    () => (datos?.libres || []).filter(f => Number(f.stock) !== 0),
    [datos],
  );

  /* ─── estados vacíos ─── */
  const Encabezado = (
    <header className="bg-brand-purple-900 text-white px-6 py-4 flex items-center gap-3">
      <Link href="/admin" className="text-brand-purple-300 hover:text-white transition-colors">
        <ArrowLeft className="w-5 h-5" />
      </Link>
      <div>
        <h1 className="text-lg font-bold text-brand-yellow-400 leading-none">Control de stock y códigos</h1>
        <p className="text-brand-purple-300 text-xs mt-0.5">Según el archivo del sistema del súper (PRODUCTO.csv)</p>
      </div>
    </header>
  );

  if (estado === 'cargando') {
    return (
      <div className="min-h-screen bg-gray-50">{Encabezado}
        <div className="flex justify-center py-24">
          <div className="w-8 h-8 border-4 border-brand-purple-700 border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    );
  }

  if (estado !== 'listo') {
    return (
      <div className="min-h-screen bg-gray-50">{Encabezado}
        <div className="max-w-xl mx-auto px-4 py-16 text-center">
          <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto mb-3" />
          {estado === 'sin_instalar' ? (
            <>
              <p className="font-bold text-gray-900">Falta preparar la base de datos</p>
              <p className="text-sm text-gray-600 mt-2">
                Hay que correr una sola vez el archivo <code className="bg-gray-100 px-1 rounded">scripts/migracion_control_stock.sql</code> en
                Supabase → SQL Editor. Después, con el próximo archivo que mande la PC del súper, esta página se empieza a llenar.
              </p>
            </>
          ) : (
            <p className="text-sm text-gray-600">No se pudo leer el control de stock. Probá recargar la página.</p>
          )}
        </div>
      </div>
    );
  }

  const sinDatos = !datos.ultimaLectura;
  const diasDeControl = diasDesde(datos.controlDesde) ?? 0;
  // ¿La última lectura trajo el mismo archivo que la anterior?
  const ultimaConCambios = hoy?.nota ? null : hoy?.actualizado_en;
  const lecturaSinCambios = ultimaConCambios && datos.ultimaLectura
    && new Date(datos.ultimaLectura) - new Date(ultimaConCambios) > 60000;
  const horasDesdeCambios = ultimaConCambios ? (Date.now() - new Date(ultimaConCambios)) / 3600000 : null;

  const TARJETAS = [
    { clave: 'activos',   titulo: 'Códigos activos',  ayuda: 'con producto' },
    { clave: 'libres',    titulo: 'Códigos libres',   ayuda: 'DISPO / NO DISPO' },
    { clave: 'negativos', titulo: 'En negativo',      ayuda: 'stock menor a 0', menosEsMejor: true },
    { clave: 'en_cero',   titulo: 'En cero',          ayuda: 'stock = 0' },
    { clave: 'con_stock', titulo: 'Con stock',        ayuda: 'stock mayor a 0' },
  ];

  const columnas = COLUMNAS[pestana];
  const ctx = { controlDesde: datos.controlDesde };
  const cantidad = id => (listas[id] || []).length;

  return (
    <div className="min-h-screen bg-gray-50">
      {Encabezado}

      <div className="max-w-6xl mx-auto px-4 py-6 space-y-6">

        {/* ¿De cuándo son los datos? */}
        <div className={`rounded-2xl border p-4 flex gap-3 ${
          sinDatos || (horasDesdeCambios ?? 0) > 30 ? 'border-amber-200 bg-amber-50/70' : 'border-gray-200 bg-white'}`}>
          <FileText className="w-5 h-5 text-brand-purple-700 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-gray-700">
            {sinDatos ? (
              <p>
                Todavía no llegó ningún archivo desde que se activó el control. Se llena solo con la próxima
                actualización de la PC del súper (lunes a sábado 8:15 y 17:15).
              </p>
            ) : (
              <>
                <p>
                  Datos del archivo leído el <strong>{fechaHora(ultimaConCambios || datos.ultimaLectura)}</strong>.
                </p>
                {lecturaSinCambios && (
                  <p className="text-gray-500 mt-0.5">
                    La última lectura ({fechaHora(datos.ultimaLectura)}) trajo el mismo archivo, sin cambios de stock:
                    no se cuenta como un día nuevo.
                  </p>
                )}
                {(horasDesdeCambios ?? 0) > 30 && (
                  <p className="text-amber-800 mt-0.5">
                    Hace más de un día que no llega un archivo con cambios. Revisá que la PC del súper haya estado prendida
                    a las 8:00 y a las 17:00, que es cuando el sistema genera el archivo.
                  </p>
                )}
              </>
            )}
          </div>
        </div>

        {/* Tarjetas */}
        {hoy && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {TARJETAS.map(t => {
              const valor = hoy[t.clave];
              const dif = anterior && anterior[t.clave] != null ? valor - anterior[t.clave] : null;
              const bien = dif != null && dif !== 0 && (t.menosEsMejor ? dif < 0 : null);
              const mal = dif != null && dif !== 0 && t.menosEsMejor && dif > 0;
              return (
                <div key={t.clave} className="card p-4 hover:shadow-sm">
                  <p className="text-xs text-gray-500">{t.titulo}</p>
                  <p className="text-2xl font-black text-gray-900 mt-1">{cant(valor)}</p>
                  <p className="text-[11px] text-gray-400">{t.ayuda}</p>
                  {dif != null && (
                    <p className={`text-[11px] font-semibold mt-1 ${bien ? 'text-green-700' : mal ? 'text-red-700' : 'text-gray-500'}`}>
                      {dif === 0 ? 'Igual' : `${dif > 0 ? '+' : '−'}${cant(Math.abs(dif))}`} desde el {diaCorto(anterior.fecha)}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Último día */}
        {hoy && hoy.cambios_stock != null && (
          <div className="card p-4 hover:shadow-sm">
            <p className="text-xs font-semibold text-gray-500 mb-2">Qué cambió el {diaCorto(hoy.fecha)}</p>
            <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-gray-700">
              <span><strong className="text-red-700">{cant(hoy.pasaron_a_negativo)}</strong> pasaron a negativo</span>
              <span><strong className="text-green-700">{cant(hoy.corregidos)}</strong> dejaron de estar en negativo</span>
              <span><strong>{cant(hoy.liberados)}</strong> códigos liberados</span>
              <span><strong>{cant(hoy.reusados)}</strong> códigos reutilizados</span>
              <span className="text-gray-500">{cant(hoy.cambios_stock)} productos cambiaron de stock</span>
            </div>
          </div>
        )}

        {/* Avance del recuento */}
        {resumen.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[
              { clave: 'negativos', titulo: 'Productos en negativo', bajada: 'Tendría que ir bajando con el recuento.' },
              { clave: 'libres',    titulo: 'Códigos libres',        bajada: 'Sube cuando se limpian códigos, baja cuando se reutilizan.' },
            ].map(g => (
              <div key={g.clave} className="card p-5 hover:shadow-sm">
                <h2 className="font-bold text-gray-900 text-sm">{g.titulo} por día</h2>
                <p className="text-xs text-gray-500 mb-3">{g.bajada}</p>
                <GraficoDiario puntos={resumen.map(r => ({ dia: r.fecha, valor: r[g.clave], nota: r.nota }))} />
              </div>
            ))}
          </div>
        )}

        {/* Listas */}
        <div className="card p-5 hover:shadow-sm">
          <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-1 px-1">
            {PESTANAS.map(p => (
              <button key={p.id} onClick={() => setPestana(p.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition-all ${
                  pestana === p.id ? 'bg-brand-purple-800 text-brand-yellow-400' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
                {p.titulo} <span className="opacity-70">({cant(cantidad(p.id))})</span>
              </button>
            ))}
          </div>

          <p className="text-xs text-gray-500 mt-3 flex gap-1.5">
            <Info className="w-3.5 h-3.5 flex-shrink-0 mt-px" />{EXPLICACION[pestana]}
          </p>

          {pestana === 'quietos' && diasDeControl < quieto && (
            <p className="text-xs text-amber-800 bg-amber-50 rounded-lg px-3 py-2 mt-2">
              El control empezó hace {diasDeControl} día{diasDeControl === 1 ? '' : 's'}: esta lista recién tiene sentido
              cuando pasen {quieto} días.
            </p>
          )}

          {pestana === 'libres' && libresRaros.length > 0 && (
            <p className="text-xs text-amber-800 bg-amber-50 rounded-lg px-3 py-2 mt-2">
              {libresRaros.length} código{libresRaros.length === 1 ? '' : 's'} libre{libresRaros.length === 1 ? '' : 's'} todavía
              tiene{libresRaros.length === 1 ? '' : 'n'} stock cargado (marcados en amarillo). Conviene dejar el stock en 0
              antes de usarlos para otro producto.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 mt-3">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input value={busqueda} onChange={e => setBusqueda(e.target.value)}
                placeholder="Buscar por código o descripción"
                className="w-full pl-9 pr-3 py-2 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-brand-purple-400" />
            </div>

            {(pestana === 'saltos' || pestana === 'aNegativo') && (
              <select value={dias} onChange={e => setDias(Number(e.target.value))}
                className="border border-gray-200 rounded-xl px-2 py-2 text-xs bg-white">
                {[1, 3, 7, 15, 30].map(d => <option key={d} value={d}>Últimos {d} día{d === 1 ? '' : 's'}</option>)}
              </select>
            )}
            {pestana === 'saltos' && (
              <select value={umbral} onChange={e => setUmbral(Number(e.target.value))}
                className="border border-gray-200 rounded-xl px-2 py-2 text-xs bg-white">
                {[10, 20, 50, 100, 200].map(u => <option key={u} value={u}>{u} unidades o más</option>)}
              </select>
            )}
            {pestana === 'quietos' && (
              <select value={quieto} onChange={e => setQuieto(Number(e.target.value))}
                className="border border-gray-200 rounded-xl px-2 py-2 text-xs bg-white">
                {[15, 30, 60, 90].map(d => <option key={d} value={d}>Sin cambios hace {d} días</option>)}
              </select>
            )}

            <button disabled={!filtradas.length}
              onClick={() => descargar(`${pestana}-${new Date().toLocaleDateString('en-CA')}`, columnas, filtradas, ctx)}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-gray-200 text-xs font-bold text-brand-purple-800 hover:bg-brand-purple-50 disabled:opacity-40">
              <Download className="w-3.5 h-3.5" />Bajar para Excel
            </button>
          </div>

          {filtradas.length === 0 ? (
            <div className="text-center py-12">
              <ClipboardList className="w-8 h-8 text-gray-300 mx-auto mb-2" />
              <p className="text-sm text-gray-500">{busqueda ? 'Nada coincide con la búsqueda.' : 'No hay productos en esta lista.'}</p>
            </div>
          ) : (
            <div className="overflow-x-auto mt-3">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-gray-500 border-b border-gray-100">
                    {columnas.map(c => (
                      <th key={c.titulo} className={`py-2 px-2 font-semibold whitespace-nowrap ${c.num || c.precio ? 'text-right' : ''}`}>{c.titulo}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtradas.slice(0, mostrar).map(f => {
                    const raro = pestana === 'libres' && Number(f.stock) !== 0;
                    return (
                      <tr key={f.id ?? f.codigo} className={`border-b border-gray-50 last:border-0 ${raro ? 'bg-amber-50' : ''}`}>
                        {columnas.map(c => {
                          const v = c.valor(f, ctx);
                          let texto = v;
                          let color = '';
                          if (c.precio) texto = formatPrecio(v);
                          else if (c.num && typeof v === 'number') {
                            texto = `${c.signo && v > 0 ? '+' : ''}${cant(v)}`;
                            if (v < 0) color = 'text-red-700';
                            else if (c.signo && v > 0) color = 'text-green-700';
                          }
                          return (
                            <td key={c.titulo} className={`py-2 px-2 ${c.num || c.precio ? 'text-right tabular-nums whitespace-nowrap' : ''} ${
                              c.titulo === 'Código' ? 'font-mono text-gray-500' : ''} ${color}`}>
                              {texto}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {filtradas.length > mostrar && (
                <button onClick={() => setMostrar(m => m + VISIBLES)}
                  className="w-full mt-3 py-2 text-sm font-semibold text-brand-purple-700 hover:bg-brand-purple-50 rounded-xl">
                  Mostrar más ({cant(filtradas.length - mostrar)} restantes)
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
