import ABREVIATURAS from './abreviaturas.json';

/**
 * Sugiere la descripción web de un producto a partir de la del sistema del
 * súper, con el mismo estilo que las que ya están en la tienda:
 *   "GALL. FORMIS CHOC/BLACK X 90 GRS" → "Galletitas Formis Choc/black x 90 g"
 *
 * `abreviaturas.json` se armó a partir de las ~2300 descripciones web que ya
 * estaban escritas (GRS → g, GALL. → Galletitas, JABON → Jabón, LS → La
 * Serenísima...). Es una sugerencia: el encargado la corrige antes de publicar.
 */

const MINUSCULA = new Set(['x', 'de', 'del', 'la', 'las', 'el', 'los', 'y', 'a', 'con', 'en', 'por', 'al', 'sin', 'para', 'p/', 's/', 'c/']);
const PREFIJOS = { 'P/': 'para', 'S/': 'sin', 'C/': 'con' };

const capitalizar = p => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();

function palabra(p, esPrimera) {
  const may = p.toUpperCase();
  if (ABREVIATURAS[may]) return ABREVIATURAS[may];
  if (/^\d/.test(p)) return p.toLowerCase();        // 1.5, 120G, 1/2
  if (!esPrimera && MINUSCULA.has(p.toLowerCase())) return p.toLowerCase();
  return capitalizar(p);
}

export function sugerirNombreWeb(descripcion) {
  const partes = String(descripcion || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  const salida = [];
  partes.forEach(p => {
    // "P/INODORO" → "para Inodoro", "S/GAS" → "sin Gas", "C/BICA" → "con Bica"
    const prefijo = Object.keys(PREFIJOS).find(pre => p.toUpperCase().startsWith(pre) && p.length > pre.length);
    if (prefijo) {
      salida.push(PREFIJOS[prefijo]);
      salida.push(palabra(p.slice(prefijo.length), false));
      return;
    }
    salida.push(palabra(p, salida.length === 0));
  });
  // "Leche la Serenísima" → "Leche La Serenísima" (es la marca).
  const texto = salida.join(' ').replace(/(^|\s)la Serenísima/g, '$1La Serenísima');
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}
