/**
 * Retira los productos duplicados "...UND" que reportó find_und_duplicates.js
 * leyendo el CSV duplicados_und_<sede>.csv de esta misma carpeta.
 *
 * SEGURIDAD:
 *   - Por defecto SOLO SIMULA (no cambia nada). Para ejecutar: agregar --aplicar
 *   - Antes de retirar, confirma que el producto a CONSERVAR del mismo grupo
 *     sigue existiendo y publicado; si no, se salta ese grupo.
 *   - Si el producto a retirar tiene pedidos → se pasa a BORRADOR (no se pierde historial).
 *   - Si no tiene pedidos → se envía a la PAPELERA (recuperable ~30 días en wp-admin).
 *   - Nunca borra definitivamente.
 *
 * Uso:
 *   node retirar_duplicados_und.js PV001              # simula Plaza
 *   node retirar_duplicados_und.js PV001 --aplicar    # ejecuta Plaza
 *   node retirar_duplicados_und.js 00301 --aplicar    # Girardota
 *   node retirar_duplicados_und.js 00201 --aplicar    # Villahermosa
 *   node retirar_duplicados_und.js 00701 --aplicar    # Barbosa
 */
import "dotenv/config";
import fs from "fs";
import wooApi, { getWooClientForSede } from "./services/woo.service.js";

function parseCsvLine(line) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function readReport(sede) {
  const file = `duplicados_und_${sede}.csv`;
  if (!fs.existsSync(file)) throw new Error(`No existe ${file}. Corre primero: node find_und_duplicates.js ${sede}`);
  const lines = fs.readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean);
  const header = parseCsvLine(lines[0]);
  return lines.slice(1).map(l => {
    const cols = parseCsvLine(l);
    return Object.fromEntries(header.map((h, i) => [h, cols[i]]));
  });
}

async function main() {
  const sede = (process.argv[2] || "").trim();
  const aplicar = process.argv.includes("--aplicar");
  if (!sede) throw new Error("Indica la sede: PV001, 00301, 00201 o 00701");

  const client = sede === "PV001" ? wooApi : await getWooClientForSede(sede);
  if (!client) throw new Error(`No hay cliente WooCommerce para la sede ${sede}`);

  const rows = readReport(sede);
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.sku_base)) groups.set(r.sku_base, []);
    groups.get(r.sku_base).push(r);
  }

  console.log(`${aplicar ? "🚨 EJECUTANDO" : "🧪 SIMULACIÓN (no se cambia nada)"} — sede ${sede}, ${groups.size} grupos\n`);
  const resumen = { papelera: 0, borrador: 0, saltados: 0, errores: 0 };

  for (const [base, items] of groups) {
    const keep = items.find(i => i.accion_sugerida === "CONSERVAR");
    const toRemove = items.filter(i => i.accion_sugerida === "RETIRAR");
    if (!keep || toRemove.length === 0) continue;

    try {
      // 1. Verificar que el que se conserva sigue vivo
      const { data: kept } = await client.get(`/products/${keep.woo_id}`, { params: { _fields: "id,status,sku" } });
      if (kept.status !== "publish") {
        console.log(`⏭️  ${base}: el que se conserva (${keep.woo_id}) está "${kept.status}", no publicado. Se salta el grupo.`);
        resumen.saltados += toRemove.length;
        continue;
      }

      for (const r of toRemove) {
        // 2. ¿Tiene pedidos?
        const ordersRes = await client.get("/orders", { params: { product: r.woo_id, per_page: 1, status: "any", _fields: "id" } });
        const tienePedidos = (ordersRes.data || []).length > 0;

        if (tienePedidos) {
          console.log(`📝 ${base}: ${r.woo_id} (${r.sku}) tiene pedidos → BORRADOR`);
          if (aplicar) await client.put(`/products/${r.woo_id}`, { status: "draft" });
          resumen.borrador++;
        } else {
          console.log(`🗑️  ${base}: ${r.woo_id} (${r.sku}) sin pedidos → PAPELERA   (se conserva ${keep.woo_id})`);
          if (aplicar) await client.delete(`/products/${r.woo_id}`, { params: { force: false } });
          resumen.papelera++;
        }
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      console.error(`❌ ${base}: ${msg}`);
      resumen.errores++;
    }
  }

  console.log("\n══════════════════════════════════════════════");
  console.log(`Papelera: ${resumen.papelera} | Borrador: ${resumen.borrador} | Saltados: ${resumen.saltados} | Errores: ${resumen.errores}`);
  if (!aplicar) console.log("ℹ️  Fue una simulación. Para ejecutar, repite el comando agregando --aplicar");
}

main().catch(err => {
  console.error("❌ Error:", err.response?.data?.message || err.message);
  process.exit(1);
});
