// ═══════════════════════════════════════════════════════════════════════
// DESCUENTOS / PROMOCIONES DESDE SIESA  →  propuestas de reglas del Gestor
// ═══════════════════════════════════════════════════════════════════════
//
// Integra dos consultas de Connekta:
//   1. merkahorro_descuentos_promociones_maria  → encabezado + líneas de promo
//   2. merkahorro_consulta_portafolio           → ítems de un portafolio
//
// Cada línea de la promoción apunta a:
//   - un ÍTEM  (columna Item)              → se usa directo
//   - un PORTAFOLIO (columna Portafolio)   → se consulta el portafolio y se
//                                            le aplica el descuento a TODOS
//                                            sus ítems activos
//   - un GRUPO DE DESCUENTO                → no soportado (se avisa)
//
// Luego cada ítem se cruza con ecommerce_products para obtener el
// woo_product_id. El resultado son PROPUESTAS de reglas (no se guarda nada):
// el front las muestra con casillas y un previo, y solo crea las que el
// usuario confirme (POST /api/content/discounts, igual que "Nueva Regla").
// ═══════════════════════════════════════════════════════════════════════

import { executeSiesaQuery } from "./siesa.client.js";
import supabase from "../../supabaseClient.js";
import wooApi from "../woo.service.js";

const Q_PROMOS = process.env.SIESA_Q_PROMOS || "merkahorro_descuentos_promociones_maria";
const Q_PORTAFOLIO = process.env.SIESA_Q_PORTAFOLIO || "merkahorro_consulta_portafolio";
// La consulta de portafolio NO recibe parámetros (Connekta no los acepta en
// esa consulta dinámica): devuelve de una vez los ítems de todos los portafolios
// que usan las promociones vigentes, y aquí se agrupan por portafolio.
// Tipo de consulta en Connekta: "dinamica" (Apis Dinámicas Siesa) o "estandar".
// Las dos consultas se crearon como dinámicas.
const Q_TIPO = process.env.SIESA_Q_TIPO || "dinamica";
// Parámetros opcionales para la consulta de promociones (ej: "f110_id_cia=1")
const PROMOS_PARAMS = process.env.SIESA_PROMOS_PARAMS || undefined;

const PAGE_SIZE = 100;     // tamPag fijo en siesa.client.js
const MAX_PAGES = 300;     // tope de seguridad (30.000 filas)
// Todo lo que viene de SIESA se importa como SEPARATA (1=Separata, 5=Autoliquidable, 10=Semanal)
const DEFAULT_PRIORITY = 1;

// Centro de operación SIESA → código de sede del Gestor.
// Se puede sobreescribir con SIESA_CO_TO_SEDE='{"001":"PV001","003":"00301"}'.
// Si un CO no está aquí se intenta deducir comparándolo con wc_sedes.codigo_siesa.
let CO_TO_SEDE = {};
try {
  if (process.env.SIESA_CO_TO_SEDE) CO_TO_SEDE = JSON.parse(process.env.SIESA_CO_TO_SEDE);
} catch {
  console.warn("⚠️ SIESA_CO_TO_SEDE no es un JSON válido, se ignora");
}

const DAY_WORDS = [
  [/\blun/, 1], [/\bmar(?!z)/, 2], [/\bmi[eé]/, 3], [/\bjue/, 4],
  [/\bvie/, 5], [/\bs[aá]b/, 6], [/\bdom/, 0],
];

// ─────────────────────────── utilidades ───────────────────────────

const norm = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/** Lee una columna sin importar mayúsculas, tildes, espacios o símbolos. */
function makeGetter(row) {
  const map = {};
  for (const k of Object.keys(row || {})) map[norm(k)] = row[k];
  return (...names) => {
    for (const n of names) {
      const v = map[norm(n)];
      if (v !== undefined && v !== null) return typeof v === "string" ? v.trim() : v;
    }
    return null;
  };
}

const toNum = (v) => {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "number") return v;
  const n = parseFloat(String(v).replace(/\s/g, "").replace(",", "."));
  return isNaN(n) ? 0 : n;
};

const isActivo = (v) => {
  if (v === null || v === undefined || v === "") return true;
  const s = norm(v);
  return s === "activo" || s === "1" || s === "true" || s === "si";
};

function toISODate(v) {
  if (!v) return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

const todayBogota = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" });

const itemKey = (v) => String(v ?? "").trim().toUpperCase().replace(/^0+(?=\d)/, "");

function parseDays(frecuencia) {
  const f = String(frecuencia || "").toLowerCase();
  if (!f) return [];
  const days = DAY_WORDS.filter(([re]) => re.test(f)).map(([, d]) => d);
  return [...new Set(days)];
}

async function fetchAllPages(descripcion, parametros) {
  const all = [];
  const t0 = Date.now();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = await executeSiesaQuery({ descripcion, parametros, tipo: Q_TIPO }, page);
    if (!rows || rows.length === 0) break;
    all.push(...rows);
    if (page % 10 === 0) console.log(`⏳ ${descripcion}: página ${page} (${all.length} filas, ${Math.round((Date.now() - t0) / 1000)}s)`);
    if (rows.length < PAGE_SIZE) break;
    if (page === MAX_PAGES) {
      console.warn(`⚠️ ${descripcion}: se alcanzó el tope de ${MAX_PAGES} páginas; puede haber filas sin leer. Filtra la consulta en Connekta.`);
      all.truncated = true;
    }
  }
  console.log(`✅ ${descripcion}: ${all.length} filas en ${Math.round((Date.now() - t0) / 1000)}s`);
  return all;
}

// ─────────────────────────── portafolios ───────────────────────────

/**
 * Trae TODOS los ítems de portafolio que devuelve la consulta (una sola vez)
 * y los agrupa por código de portafolio: Map<normPortafolio, {id, descripcion, items}>
 */
async function fetchPortafolios() {
  const rows = await fetchAllPages(Q_PORTAFOLIO, undefined);
  const map = new Map();
  for (const row of rows) {
    const g = makeGetter(row);
    const portafolio = g("Portafolio");
    if (!portafolio) continue;
    if (!isActivo(g("EstadoItemPortafolio", "Estado item portafolio"))) continue;
    const item = g("Item");
    if (item === null) continue;
    const k = norm(portafolio);
    if (!map.has(k)) map.set(k, { id: String(portafolio), descripcion: g("DescPortafolio", "Desc portafolio"), items: [], seen: new Set() });
    const pf = map.get(k);
    const ik = itemKey(item);
    if (pf.seen.has(ik)) continue;
    pf.seen.add(ik);
    pf.items.push({ item: String(item).trim(), desc: g("DescItem", "Desc item") || "" });
  }
  return map;
}

function getPortafolio(map, portafolioId, error) {
  if (error) return { id: portafolioId, items: [], warnings: [`Error consultando portafolios: ${error}`] };
  const pf = map.get(norm(portafolioId));
  if (!pf || pf.items.length === 0) {
    return { id: portafolioId, items: [], warnings: [`El portafolio ${portafolioId} no devolvió ítems activos en "${Q_PORTAFOLIO}".`] };
  }
  return { ...pf, warnings: [] };
}

// ─────────────────────────── sedes ───────────────────────────

async function loadSedes() {
  const { data, error } = await supabase
    .from("wc_sedes")
    .select("codigo_siesa, nombre")
    .eq("activa", true);
  if (error) throw new Error("Error consultando sedes: " + error.message);
  return (data || []).map((s) => ({ code: String(s.codigo_siesa).trim(), nombre: s.nombre }));
}

function resolveSede(co, sedes) {
  if (!co) return null; // sin CO = todas las sedes
  const c = String(co).trim().toUpperCase();
  if (CO_TO_SEDE[c]) return CO_TO_SEDE[c];
  const codes = sedes.map((s) => s.code.toUpperCase());
  const exact = codes.find((s) => s === c);
  if (exact) return exact;
  const starts = codes.filter((s) => s.startsWith(c));
  if (starts.length === 1) return starts[0];
  const ends = codes.filter((s) => s.endsWith(c));
  if (ends.length === 1) return ends[0];
  return undefined; // desconocido
}

// ─────────────────────────── productos Woo ───────────────────────────

async function loadWooMap(itemIds) {
  const variants = new Set();
  for (const id of itemIds) {
    const raw = String(id).trim();
    variants.add(raw);
    variants.add(itemKey(raw));
  }
  const list = [...variants].filter(Boolean);
  const map = new Map();
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const { data, error } = await supabase
      .from("ecommerce_products")
      .select("item, woo_product_id, woo_name, ecommerce_active")
      .in("item", chunk);
    if (error) throw new Error("Error cruzando productos: " + error.message);
    for (const p of data || []) {
      if (!p.woo_product_id) continue;
      const k = itemKey(p.item);
      // Si hay duplicados, preferir el activo en ecommerce
      if (!map.has(k) || (p.ecommerce_active && !map.get(k).ecommerce_active)) map.set(k, p);
    }
  }
  return map;
}

// ─────────────────────────── variaciones (unidad / paca) ───────────────────────────

const UNIT_RE = /(UNIDAD|UNID|UND|UN)$/;
const WEIGHT_RE = /(KL|KG|LB)$/;
const _structCache = new Map(); // productId → { type, variations, time }
const STRUCT_TTL = 10 * 60 * 1000;

/** Trae tipo de producto y variaciones (SKU) desde WooCommerce principal (PV001). */
async function loadWooStructure(rawIds) {
  // Supabase puede devolver el ID como texto y WooCommerce como número: normalizar a número
  const productIds = [...new Set(rawIds.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  const out = new Map();
  const now = Date.now();
  const pending = [];
  for (const id of productIds) {
    const c = _structCache.get(id);
    if (c && now - c.time < STRUCT_TTL) out.set(id, c);
    else pending.push(id);
  }
  // 1) Tipo de producto: 100 por llamada
  const variable = [];
  for (let i = 0; i < pending.length; i += 100) {
    const chunk = pending.slice(i, i + 100);
    const res = await wooApi.get("/products", {
      params: { include: chunk.join(","), per_page: 100, _fields: "id,type,sku" },
    });
    const got = new Set();
    for (const p of res.data || []) {
      got.add(p.id);
      if (p.type === "variable") variable.push(p.id);
      else { const v = { type: p.type, variations: [], time: now }; _structCache.set(p.id, v); out.set(p.id, v); }
    }
    for (const id of chunk) if (!got.has(id)) out.set(id, { type: "missing", variations: [], time: now });
  }
  // 2) Variaciones de los productos variables: 5 en paralelo
  let idx = 0;
  const worker = async () => {
    while (idx < variable.length) {
      const id = variable[idx++];
      const res = await wooApi.get(`/products/${id}/variations`, { params: { per_page: 100, _fields: "id,sku" } });
      const v = { type: "variable", variations: (res.data || []).map((x) => ({ id: x.id, sku: String(x.sku || "").trim().toUpperCase() })), time: now };
      _structCache.set(id, v);
      out.set(id, v);
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, variable.length) }, worker));
  return out;
}

const presentacionLabel = (suffix) => {
  if (!suffix) return "Producto";
  const m = suffix.match(/^P(\d+)$/);
  if (m) return `Paca x${m[1]}`;
  if (UNIT_RE.test(suffix)) return "Unidad";
  return suffix;
};

/**
 * Decide a qué presentación va el descuento:
 *  - Con variación pedida (P6): debe existir la variación ítem+P6 → solo a esa.
 *  - Sin variación pedida: producto simple → al producto; variable → a la variación
 *    de UNIDAD (UND/UN...). Carnes Kg/Lb se deja al producto (el backend ya lo maneja).
 */
function resolveVariation(it, w, structure, structureError) {
  const base = String(it.item).trim().toUpperCase();
  const st = structure.get(Number(w.woo_product_id));

  if (!st) {
    // No se pudo verificar: se deja como venía, marcado sin verificar
    return it.variation
      ? { ok: true, variation_suffix: it.variation, variation_sku: `${base}${it.variation}`, presentacion: presentacionLabel(it.variation), verificado: false }
      : { ok: true, presentacion: "Producto", verificado: !structureError };
  }
  if (st.type === "missing") return { ok: false, reason: "El producto no existe en WooCommerce" };

  const findVar = (suffix) =>
    st.variations.find((v) => v.sku === `${base}${suffix}`) ||
    st.variations.find((v) => v.sku.startsWith(base) && v.sku.endsWith(suffix));

  if (it.variation) {
    if (st.type !== "variable") return { ok: false, reason: `Pide ${presentacionLabel(it.variation)} pero el producto no tiene variaciones` };
    const v = findVar(it.variation);
    if (!v) return { ok: false, reason: `No existe la variación ${presentacionLabel(it.variation)} (${base}${it.variation})` };
    return { ok: true, variation_suffix: it.variation, variation_sku: v.sku, presentacion: presentacionLabel(it.variation) };
  }

  if (st.type !== "variable") return { ok: true, presentacion: "Producto" };

  const unit = st.variations.find((v) => v.sku.startsWith(base) && UNIT_RE.test(v.sku));
  if (unit) {
    const suffix = unit.sku.slice(base.length) || "UND";
    return { ok: true, variation_suffix: suffix, variation_sku: unit.sku, presentacion: "Unidad" };
  }
  if (st.variations.length > 0 && st.variations.every((v) => WEIGHT_RE.test(v.sku))) {
    return { ok: true, presentacion: "Por peso (Kg/Lb)" };
  }
  return { ok: false, reason: "Producto con variaciones pero sin variación de unidad; SIESA no indica la paca (Cant. máxima = 0)" };
}

// ─────────────────────────── principal ───────────────────────────

// Caché corto de las filas de promociones: el paso "expandir" (al dar Ver previo)
// reutiliza las mismas filas que se listaron, sin volver a consultar SIESA.
const PROMO_CACHE_TTL = 5 * 60 * 1000;
let _promoCache = null; // { rows, time }

async function getPromoRows(force = false) {
  if (!force && _promoCache && Date.now() - _promoCache.time < PROMO_CACHE_TTL) return _promoCache.rows;
  const rows = await fetchAllPages(Q_PROMOS, PROMOS_PARAMS);
  _promoCache = { rows, time: Date.now() };
  return rows;
}

/**
 * Consulta SIESA y arma propuestas de reglas de descuento.
 *
 * Por defecto NO expande portafolios (rápido): las líneas por portafolio quedan como
 * "pendientes" en cada propuesta. Con `expandKeys` se expanden SOLO las propuestas
 * indicadas (las que el usuario seleccionó) y se devuelven completas.
 *
 * @param {object} opts
 * @param {boolean} [opts.includeExpired=false]  incluir promociones vencidas
 * @param {boolean} [opts.includeInactive=false] incluir encabezados/líneas inactivas
 * @param {string[]|null} [opts.expandKeys=null] keys de propuestas a expandir
 */
export async function getSiesaDiscountProposals({ includeExpired = false, includeInactive = false, expandKeys = null } = {}) {
  const today = todayBogota();
  const globalWarnings = [];
  const expanding = Array.isArray(expandKeys);

  const [rawRows, sedes] = await Promise.all([getPromoRows(!expanding), loadSedes()]);

  // 1. Normalizar líneas
  const lines = [];
  let skippedInactive = 0, skippedExpired = 0;
  for (const row of rawRows) {
    const g = makeGetter(row);
    const promoId = String(g("Promocion", "Dscto/promocion", "Dscto promocion") ?? "").trim();
    if (!promoId) continue;
    const line = {
      promoId,
      promoDesc: g("DescPromocion", "Descripcion dscto/promocion", "Descripcion dscto promocion") || `Promoción ${promoId}`,
      nroLinea: g("Nro linea"),
      promoActiva: isActivo(g("Estado dscto")),
      lineaActiva: isActivo(g("Estado linea")),
      item: g("Item") !== null ? String(g("Item")).trim() : null,
      itemDesc: g("Desc item") || "",
      fechaIni: toISODate(g("Fecha inicial")),
      fechaFin: toISODate(g("Fecha final")),
      portafolio: g("Portafolio") || null,
      portafolioDesc: g("Desc portafolio") || null,
      frecuencia: g("Frecuencia") || null,
      valor: toNum(g("Valor dscto")),
      pct: toNum(g("PorcDscto", "% dscto", "dscto", "porcentaje dscto")),
      cantMin: toNum(g("Cant minima")),
      cantMax: toNum(g("Cant maxima")),
      grupo: g("Grupo dscto item") || null,
      co: g("CO") || null,
      coDesc: g("Desc C.O.", "Desc CO") || null,
    };
    if (!includeInactive && (!line.promoActiva || !line.lineaActiva)) { skippedInactive++; continue; }
    if (!includeExpired && line.fechaFin && line.fechaFin < today) { skippedExpired++; continue; }
    lines.push(line);
  }

  // 2. Agrupar líneas por promo + tipo + valor + fechas + frecuencia.
  //    Las líneas por portafolio entran como un "pseudo ítem" (PF:<id>) que se expande después.
  const groups = new Map();
  for (const l of lines) {
    const kind = l.pct > 0 ? "percentage" : l.valor > 0 ? "value_discount" : null;
    const gKey = [l.promoId, kind, kind === "percentage" ? l.pct : "", l.fechaIni, l.fechaFin, l.frecuencia].join("|");
    if (!groups.has(gKey)) {
      groups.set(gKey, {
        promoId: l.promoId, promoDesc: l.promoDesc, kind, pct: l.pct,
        fechaIni: l.fechaIni, fechaFin: l.fechaFin, frecuencia: l.frecuencia,
        lines: [], warnings: new Set(), entries: [], portafolios: new Set(), unknownCOs: new Set(),
      });
    }
    const grp = groups.get(gKey);
    grp.lines.push(l.nroLinea);

    if (!kind) { grp.warnings.add(`Línea ${l.nroLinea}: sin % ni valor de descuento, se omite.`); continue; }
    // Si la cantidad mínima coincide con la paca (Cant. máxima), comprar la paca ya la cumple.
    if (l.cantMin > 1 && Math.round(l.cantMin) !== Math.round(l.cantMax)) {
      grp.warnings.add(`Línea ${l.nroLinea}: exige cantidad mínima ${l.cantMin}${l.cantMax > 0 ? ` (paca de ${l.cantMax})` : ""} — no se replica en la tienda.`);
    }

    const sede = resolveSede(l.co, sedes);
    if (sede === undefined) {
      grp.unknownCOs.add(`${l.co}${l.coDesc ? ` (${l.coDesc})` : ""}`);
      continue;
    }

    // Regla de presentación (igual que el cargue de separatas por CSV):
    //   Cant. máxima > 0  → el descuento es para la PACA de esa cantidad (sufijo P{n})
    //   Cant. máxima = 0  → unidad / producto sin variaciones
    const variation = l.cantMax > 0 ? `P${Math.round(l.cantMax)}` : null;

    if (l.item) {
      grp.entries.push({ item: l.item, desc: l.itemDesc, origen: "Ítem", sede, amount: l.valor, variation });
    } else if (l.portafolio) {
      grp.portafolios.add(l.portafolio);
      grp.entries.push({ portafolio: l.portafolio, desc: l.portafolioDesc || "", origen: `Portafolio ${l.portafolio}`, sede, amount: l.valor, variation });
    } else if (l.grupo) {
      grp.warnings.add(`Línea ${l.nroLinea}: aplica al grupo de descuento "${l.grupo}" (no soportado, se omite).`);
    } else {
      grp.warnings.add(`Línea ${l.nroLinea}: no tiene ítem, portafolio ni grupo, se omite.`);
    }
  }

  // 3. Armar "partes" de cada propuesta (separando por conjunto de sedes)
  const parts = [];
  for (const grp of groups.values()) {
    if (grp.unknownCOs.size > 0) {
      grp.warnings.add(`Centros de operación sin sede asociada (se omiten): ${[...grp.unknownCOs].join(", ")}.`);
    }

    const byItem = new Map();
    for (const e of grp.entries) {
      const base = e.portafolio ? `PF:${norm(e.portafolio)}` : itemKey(e.item);
      const k = `${base}|${e.variation || ""}`;
      const cur = byItem.get(k) || {
        item: e.item || null, itemKey: e.item ? itemKey(e.item) : null, portafolio: e.portafolio || null,
        variation: e.variation, desc: e.desc, origen: e.origen, sedes: new Set(), all: false, amount: e.amount,
      };
      if (e.sede === null) cur.all = true; else cur.sedes.add(e.sede);
      byItem.set(k, cur);
    }

    const bySedeSig = new Map();
    for (const [k, v] of byItem) {
      const sig = v.all ? "ALL" : [...v.sedes].sort().join(",");
      if (!bySedeSig.has(sig)) bySedeSig.set(sig, []);
      bySedeSig.get(sig).push({ key: k, ...v });
    }

    const days = parseDays(grp.frecuencia);
    const scheduleType = days.length > 0 ? "days" : grp.fechaIni || grp.fechaFin ? "date_range" : "always";
    if (days.length > 0 && (grp.fechaIni || grp.fechaFin)) {
      grp.warnings.add(`Frecuencia "${grp.frecuencia}": se programa por días; las fechas ${grp.fechaIni || "?"} a ${grp.fechaFin || "?"} quedan como referencia.`);
    } else if (grp.frecuencia && days.length === 0 && norm(grp.frecuencia) !== "diaria" && norm(grp.frecuencia) !== "todoslosdias") {
      grp.warnings.add(`Frecuencia "${grp.frecuencia}" no reconocida, se usa el rango de fechas.`);
    }

    if (bySedeSig.size === 0) {
      parts.push({ grp, sedesArr: null, entries: [], scheduleType, days, splitCount: 0 });
      continue;
    }
    for (const [sig, entries] of bySedeSig) {
      parts.push({ grp, sedesArr: sig === "ALL" ? null : sig.split(","), entries, scheduleType, days, splitCount: bySedeSig.size });
    }
  }
  for (const p of parts) p.key = proposalKey(p.grp, p.sedesArr);

  // 4. ¿Qué partes se procesan? Listado: todas (sin expandir). Expandir: solo las pedidas.
  const wanted = expanding ? parts.filter((p) => expandKeys.includes(p.key)) : parts;

  // 5. Expandir portafolios SOLO si se pidió
  let portafolioMap = new Map();
  let portafolioError = null;
  const neededPf = expanding ? [...new Set(wanted.flatMap((p) => p.entries.filter((e) => e.portafolio).map((e) => e.portafolio)))] : [];
  if (neededPf.length > 0) {
    try {
      portafolioMap = await fetchPortafolios();
    } catch (err) {
      portafolioError = (typeof err.response?.data?.detalle === "string" && err.response.data.detalle) || err.message;
    }
  }

  for (const p of wanted) {
    const direct = p.entries.filter((e) => !e.portafolio);
    const pseudo = p.entries.filter((e) => e.portafolio);
    p.pending = [];
    if (!expanding) {
      p.items = direct;
      p.pending = pseudo.map((e) => ({ portafolio: e.portafolio, desc: e.desc, variation: e.variation }));
      continue;
    }
    // Expandir: ítems del portafolio heredan monto, presentación y sedes de su línea.
    // Un ítem que ya viene directo en la promoción manda sobre el del portafolio.
    const seen = new Set(direct.map((e) => `${e.itemKey}|${e.variation || ""}`));
    const items = [...direct];
    for (const e of pseudo) {
      const pf = getPortafolio(portafolioMap, e.portafolio, portafolioError);
      pf.warnings.forEach((w) => p.grp.warnings.add(w));
      const origen = `Portafolio ${e.portafolio}${pf.descripcion || e.desc ? ` · ${pf.descripcion || e.desc}` : ""}`;
      for (const it of pf.items) {
        const ik = itemKey(it.item);
        const k = `${ik}|${e.variation || ""}`;
        if (seen.has(k)) continue;
        seen.add(k);
        items.push({ ...e, portafolio: null, item: it.item, itemKey: ik, desc: it.desc, origen });
      }
    }
    p.items = items;
  }

  // 6. Cruzar con WooCommerce (solo los ítems de las partes procesadas)
  const allItems = new Set(wanted.flatMap((p) => p.items.map((e) => e.item)));
  const wooMap = await loadWooMap([...allItems]);
  let structure = new Map();
  let structureError = null;
  try {
    structure = await loadWooStructure([...new Set([...wooMap.values()].map((w) => w.woo_product_id))]);
  } catch (err) {
    structureError = err.message;
    globalWarnings.push(`No se pudieron verificar las variaciones (unidad/paca) en WooCommerce: ${err.message}. Revisa el previo con cuidado.`);
  }

  // 7. Construir propuestas
  const proposals = wanted.map((p) => {
    const found = [], missing = [];
    for (const it of p.items) {
      const w = wooMap.get(it.itemKey);
      if (!w) { missing.push({ ...it, reason: "No está en la tienda" }); continue; }
      const r = resolveVariation(it, w, structure, structureError);
      if (r.ok) found.push({ ...it, woo_product_id: w.woo_product_id, woo_name: w.woo_name, ...r });
      else missing.push({ ...it, reason: r.reason });
    }
    return buildProposal(p, found, missing);
  });

  // Ordenar por fecha de inicio y luego por código de promoción
  proposals.sort((a, b) => (a.rule.date_start || "").localeCompare(b.rule.date_start || "") || a.siesa_id.localeCompare(b.siesa_id));

  if (!expanding) {
    if (rawRows.truncated) globalWarnings.push(`La consulta de promociones superó ${MAX_PAGES * PAGE_SIZE} filas y no se leyó completa: filtra solo promociones activas y vigentes en Connekta.`);
    if (skippedInactive) globalWarnings.push(`${skippedInactive} línea(s) inactivas omitidas.`);
    if (skippedExpired) globalWarnings.push(`${skippedExpired} línea(s) vencidas omitidas.`);
  } else {
    const foundKeys = new Set(proposals.map((p) => p.key));
    const lost = expandKeys.filter((k) => !foundKeys.has(k));
    if (lost.length) globalWarnings.push(`${lost.length} promoción(es) ya no aparecen en SIESA (pudieron cambiar o vencerse). Recarga la lista.`);
  }

  return {
    ok: true,
    today,
    expanded: expanding,
    total_lines: rawRows.length,
    portafolios_consultados: neededPf.length,
    warnings: globalWarnings,
    data: proposals,
  };
}

function proposalKey(grp, sedesArr) {
  return `${grp.promoId}|${grp.kind}|${grp.pct}|${grp.fechaIni}|${grp.fechaFin}|${grp.frecuencia || ""}|${sedesArr ? sedesArr.join(",") : "ALL"}`;
}

function buildProposal(part, found, missing) {
  const { grp, sedesArr, scheduleType, days, splitCount, pending = [] } = part;
  const valueLabel = grp.kind === "percentage" ? `${grp.pct}%` : "valor por producto";
  let title = grp.promoDesc;
  if (splitCount > 1 && sedesArr) title += ` — ${sedesArr.join(", ")}`;

  const isValue = grp.kind === "value_discount";
  const rule = {
    title,
    discount_type: grp.kind || "percentage",
    discount_value: grp.kind === "percentage" ? grp.pct : 0,
    applies_to: "products",
    // Si el descuento es para una variación (paca/unidad) se envía el SKU de la variación:
    // el plugin de WordPress lo convierte al ID local de cada sede (wc_get_product_id_by_sku),
    // así FlyCart aplica SOLO a esa presentación y no a todas.
    applies_to_ids: [...new Set(found.map((f) => (f.variation_sku ? f.variation_sku : f.woo_product_id)))],
    applies_to_names: found.map((f) => `${f.woo_name || f.desc} (${f.item})${f.variation_suffix ? ` [${f.variation_suffix}]` : ""}`),
    product_discounts: found.map((f) => ({
      sku: f.item,
      variation: f.variation_suffix || null,
      woo_product_id: f.woo_product_id,
      name: f.woo_name || f.desc,
      discount_amount: isValue ? Math.round(f.amount) : 0,
    })),
    schedule_type: scheduleType,
    schedule_days: days,
    date_start: grp.fechaIni,
    date_end: grp.fechaFin,
    active: true,
    sedes: sedesArr,
    priority: DEFAULT_PRIORITY,
    badge_enabled: false,
    badge_text: "",
    badge_bg_color: "#160857",
    badge_text_color: "#88dc00",
    cart_condition_type: null,
    cart_condition_value: 0,
  };

  return {
    key: part.key,
    siesa_id: grp.promoId,
    siesa_desc: grp.promoDesc,
    value_label: valueLabel,
    frecuencia: grp.frecuencia,
    lineas: grp.lines,
    portafolios: [...grp.portafolios],
    // Portafolios aún sin expandir (se expanden al dar "Ver previo")
    pending_portafolios: pending.map((p) => ({ portafolio: p.portafolio, desc: p.desc, variation: p.variation || null })),
    warnings: [...grp.warnings],
    items: found.map((f) => ({
      item: f.item, desc: f.desc, woo_product_id: f.woo_product_id, woo_name: f.woo_name,
      origen: f.origen, discount_amount: isValue ? Math.round(f.amount) : null,
      variation: f.variation_suffix || null, variation_sku: f.variation_sku || null,
      presentacion: f.presentacion, verificado: f.verificado !== false,
    })),
    missing: missing.map((m) => ({ item: m.item, desc: m.desc, origen: m.origen, variation: m.variation || null, reason: m.reason || null })),
    selectable: (found.length > 0 || pending.length > 0) && !!grp.kind,
    rule,
  };
}
