'use client';

import { useEffect, useRef, useState } from 'react';

const ALTO = 150;
const MARGEN = { arriba: 14, abajo: 22, izq: 40, der: 12 };
const DIA = 86400000;

const aFecha = dia => new Date(`${dia}T12:00:00`);
const corta = dia => { const [, m, d] = dia.split('-'); return `${d}/${m}`; };
const numero = n => Number(n).toLocaleString('es-AR');

/**
 * Línea de un solo valor por día. El eje X respeta las fechas: si faltan días
 * (domingos, días sin archivo) se ve el hueco en vez de juntar los puntos.
 */
export default function GraficoDiario({ puntos, formato = numero }) {
  const caja = useRef(null);
  const [ancho, setAncho] = useState(0);
  const [activo, setActivo] = useState(null);

  useEffect(() => {
    const el = caja.current;
    if (!el) return;
    const obs = new ResizeObserver(([e]) => setAncho(Math.floor(e.contentRect.width)));
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  if (!puntos.length) {
    return <div ref={caja} className="h-[150px] flex items-center justify-center text-xs text-gray-400">Sin datos todavía</div>;
  }

  const t0 = aFecha(puntos[0].dia).getTime();
  const t1 = aFecha(puntos[puntos.length - 1].dia).getTime();
  const valores = puntos.map(p => p.valor);
  let min = Math.min(...valores);
  let max = Math.max(...valores);
  if (min === max) { min -= 1; max += 1; }
  const holgura = (max - min) * 0.15;
  min = Math.max(0, min - holgura);
  max += holgura;

  const anchoUtil = Math.max(ancho - MARGEN.izq - MARGEN.der, 1);
  const altoUtil = ALTO - MARGEN.arriba - MARGEN.abajo;
  const x = dia => MARGEN.izq + (t1 === t0 ? anchoUtil / 2 : ((aFecha(dia).getTime() - t0) / (t1 - t0)) * anchoUtil);
  const y = v => MARGEN.arriba + (1 - (v - min) / (max - min)) * altoUtil;

  const marcas = [min, (min + max) / 2, max].map(v => Math.round(v));
  const camino = puntos.map((p, i) => `${i ? 'L' : 'M'}${x(p.dia).toFixed(1)},${y(p.valor).toFixed(1)}`).join(' ');
  const p = activo != null ? puntos[activo] : null;

  // Hover: el punto más cercano a la posición del mouse.
  const mover = e => {
    const r = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - r.left;
    let mejor = 0;
    puntos.forEach((pt, i) => { if (Math.abs(x(pt.dia) - mx) < Math.abs(x(puntos[mejor].dia) - mx)) mejor = i; });
    setActivo(mejor);
  };

  return (
    <div ref={caja} className="relative select-none">
      {ancho > 0 && (
        <svg width={ancho} height={ALTO} onPointerMove={mover} onPointerDown={mover}
          onPointerLeave={() => setActivo(null)} className="block" role="img">
          {marcas.map((v, i) => (
            <g key={i}>
              <line x1={MARGEN.izq} x2={ancho - MARGEN.der} y1={y(v)} y2={y(v)} stroke="#f1f1f4" />
              <text x={MARGEN.izq - 6} y={y(v) + 3} textAnchor="end" className="fill-gray-400" fontSize="10">{numero(v)}</text>
            </g>
          ))}
          <text x={MARGEN.izq} y={ALTO - 6} className="fill-gray-400" fontSize="10">{corta(puntos[0].dia)}</text>
          {puntos.length > 1 && (
            <text x={ancho - MARGEN.der} y={ALTO - 6} textAnchor="end" className="fill-gray-400" fontSize="10">
              {corta(puntos[puntos.length - 1].dia)}
            </text>
          )}

          {p && <line x1={x(p.dia)} x2={x(p.dia)} y1={MARGEN.arriba} y2={ALTO - MARGEN.abajo} stroke="#d4d4d8" strokeDasharray="3 3" />}
          <path d={camino} fill="none" stroke="#6D28D9" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {puntos.map((pt, i) => (
            <circle key={pt.dia} cx={x(pt.dia)} cy={y(pt.valor)} r={i === activo ? 5 : 3.5}
              fill="#6D28D9" stroke="#fff" strokeWidth="2" />
          ))}
        </svg>
      )}

      {p && (
        <div className="absolute top-0 pointer-events-none bg-gray-900 text-white text-xs rounded-lg px-2.5 py-1.5 shadow-lg whitespace-nowrap"
          style={{ left: Math.min(Math.max(x(p.dia) - 60, 0), Math.max(ancho - 130, 0)) }}>
          <span className="text-gray-300">{corta(p.dia)}</span> · <strong>{formato(p.valor)}</strong>
          {p.nota && <div className="text-gray-300 text-[10px] mt-0.5">{p.nota}</div>}
        </div>
      )}
    </div>
  );
}
