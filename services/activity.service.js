import supabase from "../supabaseClient.js";

// SIESA activity snapshot, loaded nightly by the "Sincronización Diaria Siesa"
// workflow of the frontend repo (scripts/siesa_actividad_sync.js).
const ITEMS_TABLE = "items_siesa_actividad";
const WAREHOUSE_TABLE = "items_siesa_actividad_bodega";

// The snapshot stores items without leading zeros.
const normalizeItem = (item) => String(item ?? "").trim().replace(/^0+(?=.)/, "");

/**
 * Adds `actividad` to the rows of ONE catalog page.
 *
 * Queried per page instead of joined into the cached catalog: the warehouse
 * table holds ~95k rows, too many to download on every cold start.
 *
 * Never throws. The snapshot is informative, so if it cannot be read the
 * catalog is still served, with `actividad: null`.
 */
export async function attachActivity(rows, sedeCode, db = supabase) {
  if (!rows.length) return rows;
  const items = [...new Set(rows.map((r) => normalizeItem(r.item)))];

  try {
    const [itemsRes, warehouseRes] = await Promise.all([
      db.from(ITEMS_TABLE).select("item, estado, fecha_creacion, synced_at").in("item", items),
      sedeCode
        ? db
            .from(WAREHOUSE_TABLE)
            .select("item, ult_compra, ult_entrada, ult_venta, disponible")
            .eq("bodega", sedeCode)
            .in("item", items)
        : { data: [], error: null },
    ]);
    if (itemsRes.error) throw itemsRes.error;
    if (warehouseRes.error) throw warehouseRes.error;

    const byItem = new Map(itemsRes.data.map((r) => [r.item, r]));
    const warehouseByItem = new Map(warehouseRes.data.map((r) => [r.item, r]));

    // New objects: `rows` are references into the shared catalog cache.
    return rows.map((row) => {
      const key = normalizeItem(row.item);
      const info = byItem.get(key);
      if (!info) return { ...row, actividad: null };
      const warehouse = warehouseByItem.get(key);
      return {
        ...row,
        actividad: {
          estado: info.estado,
          fecha_creacion: info.fecha_creacion,
          synced_at: info.synced_at,
          sede: warehouse
            ? {
                ult_compra: warehouse.ult_compra,
                ult_entrada: warehouse.ult_entrada,
                ult_venta: warehouse.ult_venta,
                disponible: warehouse.disponible,
              }
            : null,
        },
      };
    });
  } catch (error) {
    console.error("Error leyendo actividad SIESA:", error.message);
    return rows.map((row) => ({ ...row, actividad: null }));
  }
}
