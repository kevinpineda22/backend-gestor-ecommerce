/**
 * DIAGNÓSTICO (solo lectura): productos DUPLICADOS por sufijo de unidad.
 *
 * Recorre TODO el catálogo WooCommerce de una sede y agrupa los productos
 * por SKU base (sin sufijo UND/KG/GR/...). Reporta cada grupo que tenga
 * más de un producto, ej: "188690" y "188690UND", indicando:
 *   - estado (publish/draft/...)
 *   - si tiene foto
 *   - cuál está vinculado en el gestor (ecommerce_products.woo_product_id)
 *   - una SUGERENCIA de cuál conservar y cuál retirar
 *
 * NO modifica nada: ni WooCommerce ni Supabase.
 *
 * Uso:
 *   node find_und_duplicates.js              # Plaza (PV001)
 *   node find_und_duplicates.js 00301        # Girardota
 *   node find_und_duplicates.js 00701        # Barbosa
 *   node find_und_duplicates.js 00201        # Villahermosa
 *
 * Genera además un CSV: duplicados_und_<sede>.csv
 */
import "dotenv/config";
import fs from "fs";
import wooApi, { getWooClientForSede } from "./services/woo.service.js";
import supabase from "./supabaseClient.js";

const UNIT_SUFFIXES = ["UNIDAD", "UNID", "UND", "UN", "KL", "KGM", "KG", "GRM", "GR", "LTR", "LT", "ML", "MT", "CM"];

function baseSku(sku) {
  const s = String(sku || "").trim().toUpperCase();
  for (const suf of UNIT_SUFFIXES) {
    if (s.length > suf.length && s.endsWith(suf)) {
      const base = s.slice(0, -suf.length);
      // Solo considerar sufijo si lo que queda es numérico (códigos Siesa)
      if (/^\d+$/.test(base)) return base;
    }
  }
  return s;
}

async function fetchAllProducts(client) {
  const all = [];
  let page = 1;
  while (true) {
    const res = await client.get("/products", {
      params: {
        page,
        per_page: 100,
        status: "any",
        _fields: "id,sku,name,status,images,permalink,date_created",
      },
    });
    const data = res.data || [];
    all.push(...data);
    const totalPages = Number(res.headers["x-wp-totalpages"] || 1);
    process.stdout.write(`\r   Página ${page}/${totalPages} (${all.length} productos)`);
    if (page >= totalPages || data.length === 0) break;
    page++;
  }
  process.stdout.write("\n");
  return all;
}

async function loadLinkedIds() {
  const linked = new Map(); // woo_product_id -> item
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await supabase
      .from("ecommerce_products")
      .select("item, woo_product_id")
      .not("woo_product_id", "is", null)
      .range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    for (const r of data) linked.set(Number(r.woo_product_id), r.item);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return linked;
}

function suggest(group, isPV001) {
  // Preferencia: vinculado al gestor (solo aplica en PV001) > con foto > SKU sin sufijo > más antiguo
  const score = (p) =>
    (isPV001 && p.linked ? 1000 : 0) +
    (p.hasImage ? 100 : 0) +
    (p.sku === p.base ? 10 : 0) +
    (p.status === "publish" ? 1 : 0);
  const sorted = [...group].sort((a, b) => score(b) - score(a) || a.id - b.id);
  return { keep: sorted[0], remove: sorted.slice(1) };
}

async function main() {
  const sede = (process.argv[2] || "PV001").trim();
  const isPV001 = sede === "PV001";
  const client = isPV001 ? wooApi : await getWooClientForSede(sede);
  if (!client) throw new Error(`No hay cliente WooCommerce para la sede ${sede} (revisa wc_sedes).`);

  console.log(`📥 Descargando productos de WooCommerce (sede ${sede})...`);
  const products = await fetchAllProducts(client);

  console.log("📥 Cargando vínculos del gestor (ecommerce_products)...");
  const linked = isPV001 ? await loadLinkedIds() : new Map();

  // Agrupar por SKU base
  const groups = new Map();
  for (const p of products) {
    if (!p.sku) continue;
    const base = baseSku(p.sku);
    const row = {
      id: p.id,
      sku: String(p.sku).trim().toUpperCase(),
      base,
      name: p.name,
      status: p.status,
      hasImage: (p.images || []).length > 0,
      linked: linked.has(Number(p.id)),
      permalink: p.permalink,
      created: p.date_created,
    };
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(row);
  }

  const dups = [...groups.values()].filter((g) => g.length > 1);
  const bothPublished = dups.filter((g) => g.filter((p) => p.status === "publish").length > 1);

  console.log("\n══════════════════════════════════════════════");
  console.log(`Sede ${sede}: ${products.length} productos`);
  console.log(`Grupos duplicados por SKU base: ${dups.length}`);
  console.log(`  ...con 2+ publicados (el cliente puede ver el equivocado): ${bothPublished.length}`);
  console.log("══════════════════════════════════════════════\n");

  const csv = [
    "sku_base,accion_sugerida,woo_id,sku,estado,tiene_foto,vinculado_gestor,nombre,url",
  ];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;

  for (const g of dups) {
    const { keep, remove } = suggest(g, isPV001);
    console.log(`▶ ${keep.base}`);
    for (const p of [keep, ...remove]) {
      const accion = p === keep ? "CONSERVAR" : "RETIRAR";
      console.log(
        `   ${accion.padEnd(9)} id=${String(p.id).padEnd(6)} sku=${p.sku.padEnd(12)} ${p.status.padEnd(8)} ` +
        `foto=${p.hasImage ? "sí" : "NO"}  gestor=${p.linked ? "sí" : "no"}  ${p.permalink}`
      );
      csv.push([
        esc(p.base), esc(accion), esc(p.id), esc(p.sku), esc(p.status),
        esc(p.hasImage ? "si" : "no"), esc(p.linked ? "si" : "no"), esc(p.name), esc(p.permalink),
      ].join(","));
    }
  }

  const outFile = `duplicados_und_${sede}.csv`;
  fs.writeFileSync(outFile, "﻿" + csv.join("\n"), "utf8"); // BOM para que Excel lea tildes
  console.log(`\n✅ Reporte guardado en ${outFile}`);
  console.log("ℹ️  Las acciones son SUGERENCIAS. Revisa antes de borrar (pedidos, URL indexada, etc.).");
}

main().catch((err) => {
  console.error("❌ Error:", err.response?.data?.message || err.message);
  process.exit(1);
});
