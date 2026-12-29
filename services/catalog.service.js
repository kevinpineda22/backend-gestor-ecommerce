import { getWooProducts, getWooPricesByIds, getWooPricesBySkus, getWooClientForSede, getAllSedeWooClients, getProductVariations, getCategories } from "./woo.service.js";
import supabase from "../supabaseClient.js";
import wooApi from "./woo.service.js";
import { getLivePriceForItem, getAllPricesForItem } from "./siesa/siesa.prices.js";
import { getLiveStockForItem } from "./siesa/siesa.stock.js";
import { attachActivity } from "./activity.service.js";

// Sufijos de unidad que WooCommerce podría tener pegados al SKU
const UNIT_SUFFIXES = ["UNIDAD", "UNID", "UND", "UN", "KL", "KGM", "KG", "GRM", "GR", "LTR", "LT", "ML", "MT", "CM"];

/**
 * WooCommerce solo acepta stock_quantity ENTERO. SIESA devuelve decimales en
 * pesables (kilos) y puede devolver negativos (más vendido en POS que existencia).
 * Ej: disponible -26.27 → 0 ; 12.8 kg → 12.
 */
function toWooStock(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function stripUnitSuffix(sku) {
  const s = String(sku).trim().toUpperCase();
  for (const suf of UNIT_SUFFIXES) {
    if (s.length > suf.length && s.endsWith(suf)) {
      const base = s.slice(0, -suf.length);
      if (base.length > 0) return base;
    }
  }
  return null;
}

/**
 * Busca en una sede si el producto YA EXISTE, por su SKU exacto o por el SKU
 * con sufijo de unidad (ej: "188690", "188690UND", "188690UN"...).
 * Evita crear duplicados cuando el producto se cargó antes con sufijo.
 *
 * Usa el filtro `sku` de WooCommerce con varios SKUs separados por coma
 * (una sola petición por sede). Si hay varios, prefiere: SKU exacto > con foto > más antiguo.
 * Retorna el producto encontrado ({ id, sku, type, images, status }) o null.
 */
async function findExistingProductBySku(client, sku) {
  const exact = String(sku || "").trim().toUpperCase();
  if (!exact) return null;
  const base = stripUnitSuffix(exact) || exact;
  const candidates = [...new Set([exact, base, ...UNIT_SUFFIXES.map(suf => base + suf)])];

  const res = await client.get("/products", {
    params: {
      sku: candidates.join(","),
      status: "any",
      per_page: 20,
      _fields: "id,sku,type,status,images,parent_id",
    },
  });

  const found = (res.data || []).filter(p =>
    !(p.parent_id > 0) && candidates.includes(String(p.sku || "").trim().toUpperCase())
  );
  if (found.length === 0) return null;

  const score = p =>
    (String(p.sku).trim().toUpperCase() === exact ? 100 : 0) +
    ((p.images || []).length > 0 ? 10 : 0);
  found.sort((a, b) => score(b) - score(a) || a.id - b.id);

  if (found.length > 1) {
    console.warn(`⚠️ SKU ${exact}: ya hay ${found.length} productos duplicados (${found.map(p => `${p.id}=${p.sku}`).join(", ")}). Se usa ${found[0].id}. Revisar con find_und_duplicates.js`);
  }
  return found[0];
}

/**
 * Crea el producto en la sede, o si ya existe (por SKU exacto o con sufijo de
 * unidad) lo ACTUALIZA con los datos del formulario y le normaliza el SKU.
 * Retorna { id, data, action: "created" | "linked" }.
 */
async function createOrLinkProductInSede(client, sedeCode, payload, sku, { keepExistingStatus = false } = {}) {
  const existing = await findExistingProductBySku(client, sku);

  if (!existing) {
    const res = await client.post("/products", payload);
    return { id: res.data.id, data: res.data, action: "created" };
  }

  const updatePayload = { ...payload };
  // No convertir un producto variable en simple ni tocar su precio padre
  if (existing.type !== "simple") {
    delete updatePayload.type;
    delete updatePayload.regular_price;
    delete updatePayload.manage_stock;
    delete updatePayload.stock_quantity;
  }
  // Si el formulario no trae fotos, conservar las que ya tiene
  if (!updatePayload.images) delete updatePayload.images;
  // Sede NO elegida al crear: si el producto ya existía ahí, no cambiar si está publicado o no
  if (keepExistingStatus) delete updatePayload.status;

  const res = await client.put(`/products/${existing.id}`, updatePayload);
  console.log(`🔗 [${sedeCode}] SKU ${sku}: ya existía como id=${existing.id} (sku="${existing.sku}") → actualizado y vinculado, no se creó duplicado`);
  return { id: existing.id, data: res.data, action: "linked" };
}

// Caché para mapeo de categorías multi-sede (Evita bloqueos de límite de API)
const _multiSedeCatCache = {};

async function mapCategoryIdsToSede(sourceIds, targetSedeCode, targetClient) {
  if (!sourceIds || sourceIds.length === 0) return sourceIds;
  try {
    const pv001CatsRes = await getCategories(); // Categories from PV001
    if (!pv001CatsRes.ok) return sourceIds;
    const pv001Cats = pv001CatsRes.data;

    // Load target sede categories if not in cache (Inicializar rama)
    if (!_multiSedeCatCache[targetSedeCode]) {
      _multiSedeCatCache[targetSedeCode] = {};
    }
    
    const targetCache = _multiSedeCatCache[targetSedeCode];
    const mappedCategories = [];
    
    for (const sourceIdObj of sourceIds) {
      const idNum = Number(sourceIdObj.id);
      const pv001Cat = pv001Cats.find(c => c.id === idNum);
      
      if (pv001Cat && pv001Cat.name) {
        const catName = pv001Cat.name;
        const lowerName = catName.toLowerCase();
        
        // Si ya mapeamos esta categoría en esta sede, usar la caché
        if (targetCache[lowerName]) {
          mappedCategories.push({ id: targetCache[lowerName] });
          continue;
        }

        // Búsqueda específica y ligera por nombre
        try {
          const searchRes = await targetClient.get("/products/categories", { params: { search: catName } });
          const tgtCat = searchRes.data.find(tc => tc.name.toLowerCase() === lowerName);
          
          if (tgtCat) {
            targetCache[lowerName] = tgtCat.id;
            mappedCategories.push({ id: tgtCat.id });
          } else {
            mappedCategories.push({ id: idNum }); // Fallback a original
          }
        } catch (searchErr) {
          mappedCategories.push({ id: idNum }); // Fallback a original
        }
      } else {
        mappedCategories.push({ id: idNum }); // Fallback a original
      }
    }
    return mappedCategories;
  } catch (e) {
    console.error(`Error mapeando categorias para ${targetSedeCode}:`, e.message);
    return sourceIds;
  }
}

export async function debugSkuStatus(sku) {
  const report = {
    checked_sku: sku,
    siesa: null,
    supabase_map: null,
    woocommerce: null,
    conclusion: "Analizando..."
  };

  // 1. Check SIESA
  const { data: siesaItems } = await supabase
    .from("items_siesa")
    .select("*")
    .ilike("f120_id", `%${sku}%`); // Busqueda laxa para ver parecidos

  // Encontrar exacto
  const exactSiesa = siesaItems?.find(i => String(i.f120_id).trim() === sku.trim());
  
  report.siesa = { 
    found_exact: Boolean(exactSiesa), 
    candidates: siesaItems?.map(i => `[${i.f120_id}] len=${i.f120_id.length}`) || []
  };

  // 2. Check Supabase Map
  const { data: mapItem } = await supabase
    .from("ecommerce_products")
    .select("*")
    .eq("item", sku)
    .maybeSingle();

  report.supabase_map = mapItem || "NO ENTRY FOUND";

  // 3. Check WooCommerce Direct
  try {
    const wooRes = await wooApi.get("/products", {
      params: { sku: sku }
    });
    
    if (wooRes.data.length > 0) {
      const p = wooRes.data[0];
      report.woocommerce = {
        id: p.id,
        sku_raw: `[${p.sku}]`,
        status: p.status,
        name: p.name
      };
    } else {
      report.woocommerce = "NOT FOUND IN WOO BY EXACT SKU";
    }
  } catch (e) {
    report.woocommerce = "ERROR FETCHING WOO: " + e.message;
  }

  // 4. Analisis
  if (report.woocommerce?.id && !report.supabase_map?.woo_product_id) {
    report.conclusion = "CRÍTICO: Existe en Woo y Siesa, pero la tabla intermedia (ecommerce_products) NO tiene el registro. Falla de Sincronización.";
  } else if (!report.woocommerce?.id) {
    report.conclusion = "No existe en WooCommerce con ese SKU exacto.";
  } else {
    report.conclusion = "Parece estar vinculado. Verifica espacios vacíos.";
  }

  return report;
}

export async function mapWooWithSupabase() {
  // 1. Productos Woo
  const wooResult = await getWooProducts({ page: 1, perPage: 100 });

  if (!wooResult.ok) {
    return wooResult;
  }

  // 2. Productos activos en SIESA
  const { data: siesaItems, error } = await supabase
    .from("items_siesa")
    .select(`
      f120_id,
      f120_descripcion,
      grupo,
      subgrupo,
      marca,
      activo
    `)
    .eq("activo", true);

  if (error) {
    return {
      ok: false,
      message: "Error leyendo items_siesa",
      error,
    };
  }

  // 3. Mapa Woo por SKU
  const wooMap = new Map(
    wooResult.data.map((p) => [String(p.sku), p])
  );

  const linked = [];
  const onlyWoo = [];
  const onlySupabase = [];

  // 4. SIESA → Woo
  for (const item of siesaItems) {
    const sku = String(item.f120_id);
    const woo = wooMap.get(sku);

    if (woo) {
      linked.push({
        item: sku,
        woo_product_id: woo.woo_product_id,
        name: woo.name,
      });

      // Guardar / actualizar mapeo
      await supabase
        .from("ecommerce_products")
        .upsert({
          item: sku,
          woo_product_id: woo.woo_product_id,
          woo_status: woo.status,
          ecommerce_active: woo.status === "publish",
          last_sync: new Date(),
        });
    } else {
      onlySupabase.push({
        item: sku,
        descripcion: item.f120_descripcion,
        marca: item.marca,
      });
    }
  }

  // 5. Woo → SIESA
  const siesaSet = new Set(
    siesaItems.map((i) => String(i.f120_id))
  );

  for (const woo of wooResult.data) {
    if (!siesaSet.has(String(woo.sku))) {
      onlyWoo.push(woo);
    }
  }

  return {
    ok: true,
    summary: {
      woo_total: wooResult.data.length,
      siesa_total: siesaItems.length,
      linked: linked.length,
      onlyWoo: onlyWoo.length,
      onlySupabase: onlySupabase.length,
    },
    linked,
    onlyWoo,
    onlySupabase,
  };
}

// Helper para traer TODOS los registros sin importar el límite de 1000
async function fetchAllRows(table, select, orderBy = null) {
  let allData = [];
  let page = 0;
  const pageSize = 1000;
  let keepFetching = true;

  while (keepFetching) {
    const from = page * pageSize;
    const to = from + pageSize - 1;

    let query = supabase.from(table).select(select).range(from, to);
    if (orderBy) {
      query = query.order(orderBy, { ascending: true });
    }

    const { data, error } = await query;
    
    if (error) throw error;

    if (data.length > 0) {
      allData = allData.concat(data);
      if (data.length < pageSize) keepFetching = false; // Última página
      page++;
    } else {
      keepFetching = false;
    }
  }
  return allData;
}

// ═══════════════════════════════════════════════════════════════
// CACHÉ EN MEMORIA - Evita re-descargar 22k items en cada request
// ═══════════════════════════════════════════════════════════════
let _catalogCache = null;
let _catalogCacheTime = 0;
let _catalogRefreshing = false; // Flag para evitar refreshes simultáneos
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

export function invalidateCatalogCache() {
  _catalogCache = null;
  _catalogCacheTime = 0;
  console.log("🗑️ Caché de catálogo invalidado");
}

// Refresh en background (no bloquea al usuario)
function triggerBackgroundRefresh() {
  if (_catalogRefreshing) return;
  _catalogRefreshing = true;
  console.log("🔄 Refrescando catálogo en background...");
  _buildCatalog().then(catalog => {
    _catalogCache = catalog;
    _catalogCacheTime = Date.now();
    console.log("✅ Catálogo refrescado en background");
  }).catch(err => {
    console.error("❌ Error en background refresh:", err.message);
  }).finally(() => {
    _catalogRefreshing = false;
  });
}

async function getFullCatalog() {
  // STALE-WHILE-REVALIDATE:
  // Si hay caché (aunque sea viejo), servirlo inmediatamente.
  // Si el TTL expiró, disparar refresh en background.
  if (_catalogCache) {
    if ((Date.now() - _catalogCacheTime) >= CACHE_TTL_MS) {
      triggerBackgroundRefresh();
    }
    return _catalogCache;
  }

  // Cold start: no hay caché, hay que esperar
  const catalog = await _buildCatalog();
  _catalogCache = catalog;
  _catalogCacheTime = Date.now();
  return catalog;
}

async function _buildCatalog() {
  console.log("📥 Descargando catálogo completo...");
  const start = Date.now();

  try {
    // PARALELO: Descargar ambas tablas al mismo tiempo
    const [siesaItems, ecommerceMap] = await Promise.all([
      fetchAllRows("items_siesa", "f120_id, f120_descripcion, grupo, subgrupo, marca, activo"),
      fetchAllRows("ecommerce_products", "item, woo_product_id, woo_status, ecommerce_active, active_sedes, image_url, woo_name, woo_category_names, woo_tag_names")
    ]);
    console.log(`✅ SIESA: ${siesaItems.length} | Ecommerce: ${ecommerceMap.length} (${Date.now() - start}ms)`);

    // 3. Crear mapa INTELIGENTE
    const ecommerceByItem = new Map();

    ecommerceMap.forEach((e) => {
      const key = String(e.item).trim().toUpperCase();
      ecommerceByItem.set(key, e);

      const keyNoZeros = key.replace(/^0+/, '');
      if (keyNoZeros.length > 0 && keyNoZeros !== key) {
        if (!ecommerceByItem.has(keyNoZeros)) {
          ecommerceByItem.set(keyNoZeros, e);
        }
      }
    });

    // 4. Unificar
    const catalog = siesaItems.map((item) => {
      const keyRaw = String(item.f120_id).trim();
      const keySearch = keyRaw.toUpperCase();
      
      let ecommerce = ecommerceByItem.get(keySearch);

      if (!ecommerce) {
        const keyNoZeros = keySearch.replace(/^0+/, '');
        if (keyNoZeros.length > 0 && keyNoZeros !== keySearch) {
          ecommerce = ecommerceByItem.get(keyNoZeros);
        }
      }
      
      return {
        item: keyRaw,
        descripcion: item.f120_descripcion, // Siempre la descripción original del ERP
        ecommerce_name: ecommerce?.woo_name || null,
        marca: item.marca,
        grupo: item.grupo,
        subgrupo: item.subgrupo,
        exists_in_woo: Boolean(ecommerce?.woo_product_id),
        woo_product_id: ecommerce?.woo_product_id || null,
        woo_status: ecommerce?.woo_status || null,
        ecommerce_active: ecommerce?.ecommerce_active || false,
        active_sedes: ecommerce?.active_sedes || {},
        image_url: ecommerce?.image_url || null,
        // Campos Cache Directos para visualización instantánea
        woo_category_names: ecommerce?.woo_category_names || null,
        woo_tag_names: ecommerce?.woo_tag_names || null
      };
    });
    
    console.log(`🚀 Catálogo unificado: ${catalog.length} items (${Date.now() - start}ms total)`);

    return catalog;
  } catch (error) {
    console.error("Error en _buildCatalog:", error);
    throw error;
  }
}

// Pre-warm: cargar catálogo al iniciar el módulo
setTimeout(() => {
  console.log("🔥 Pre-warming catálogo...");
  getFullCatalog().catch(err => console.error("Pre-warm falló:", err.message));
}, 1000);

// Mantener compatibilidad con el endpoint original (retorna TODO)
export async function getCatalog() {
  try {
    const catalog = await getFullCatalog();
    return { ok: true, total: catalog.length, data: catalog };
  } catch (error) {
    return { ok: false, message: "Error cargando catálogo", error };
  }
}

/**
 * Catálogo paginado con filtros server-side.
 * Retorna solo la página solicitada + conteos para las tarjetas de stats.
 */
export async function getCatalogPaginated({ page = 1, pageSize = 20, search = "", filter = "all", exactSearch = false, sedeCode = "" } = {}) {
  try {
    const catalog = await getFullCatalog();

    // Conteos (por sede si se especifica, global si no)
    const counts = {
      total: catalog.length,
      active: 0,
      unlinked: 0,
      no_image: 0
    };
    for (const item of catalog) {
      // Activo: si hay sedeCode, revisar active_sedes[sedeCode]; sino, el flag global
      const isActive = sedeCode 
        ? item.active_sedes?.[sedeCode] === true
        : item.ecommerce_active;
      if (isActive) counts.active++;
      if (!item.exists_in_woo) counts.unlinked++;
      if (!item.image_url) counts.no_image++;
    }

    // Filtrar
    let filtered = catalog;

    // Filtro por búsqueda
    if (search.trim()) {
      const s = search.trim().toLowerCase();
      if (exactSearch) {
        // Búsqueda exacta por SKU/Item (Enter)
        filtered = filtered.filter(row =>
          String(row.item).trim().toLowerCase() === s
        );
      } else {
        // Búsqueda parcial por coincidencias (mientras escribe)
        filtered = filtered.filter(row =>
          String(row.item).toLowerCase().includes(s) ||
          (row.descripcion && row.descripcion.toLowerCase().includes(s)) ||
          (row.ecommerce_name && row.ecommerce_name.toLowerCase().includes(s))
        );
      }
    }

    // Filtro por tipo
    if (filter === "active") {
      filtered = filtered.filter(r => sedeCode ? r.active_sedes?.[sedeCode] === true : r.ecommerce_active);
    }
    else if (filter === "unlinked") filtered = filtered.filter(r => !r.exists_in_woo);
    else if (filter === "no_image") filtered = filtered.filter(r => !r.image_url);

    const totalFiltered = filtered.length;
    const totalPages = Math.ceil(totalFiltered / pageSize) || 1;
    const safePage = Math.min(Math.max(1, page), totalPages);
    const pageRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);
    const data = await attachActivity(pageRows, sedeCode);

    return {
      ok: true,
      data,
      page: safePage,
      pageSize,
      totalFiltered,
      totalPages,
      counts
    };
  } catch (error) {
    console.error("Error en getCatalogPaginated:", error);
    return { ok: false, message: "Error cargando catálogo", error };
  }
}

// ══════════════════════════════════════════════
// Actualizar imagen de una VARIACIÓN (multi-sede)
// ══════════════════════════════════════════════
export async function updateVariationImageInWoo(parentWooId, variationId, imageData) {
  // imageData: { src: "https://..." }
  if (!parentWooId || !variationId) throw new Error("IDs requeridos");

  const payload = { image: imageData };

  // Obtener SKU del producto padre para buscarlo en otras sedes
  const { data: prodRow } = await supabase
    .from("ecommerce_products")
    .select("item")
    .eq("woo_product_id", parentWooId)
    .maybeSingle();
  const sku = prodRow?.item;

  // Obtener atributos de la variación en PV001 para hacer match en otras sedes
  const { data: allVars } = await getProductVariations(parentWooId);
  const pvVariation = allVars.find(v => v.id === Number(variationId));
  if (!pvVariation) throw new Error("Variación no encontrada en PV001");
  const targetAttrs = pvVariation.attributes || [];

  const allClients = await getAllSedeWooClients();
  const sedeResults = [];

  for (const [sedeCode, client] of allClients.entries()) {
    try {
      let parentId = sedeCode === "PV001" ? Number(parentWooId) : null;

      if (!parentId && sku) {
        const searchRes = await client.get("/products", { params: { sku } });
        parentId = searchRes.data[0]?.id;
      }
      if (!parentId) {
        sedeResults.push({ sede: sedeCode, ok: false, reason: "Producto no encontrado" });
        continue;
      }

      let varId = sedeCode === "PV001" ? Number(variationId) : null;

      if (!varId) {
        // Encontrar la variación equivalente por atributos
        const varsRes = await client.get(`/products/${parentId}/variations`, { params: { per_page: 100 } });
        const match = varsRes.data.find(v =>
          targetAttrs.every(ta => v.attributes?.some(va => va.name === ta.name && va.option === ta.option))
        );
        varId = match?.id;
      }
      if (!varId) {
        sedeResults.push({ sede: sedeCode, ok: false, reason: "Variación no encontrada" });
        continue;
      }

      await client.put(`/products/${parentId}/variations/${varId}`, payload);
      sedeResults.push({ sede: sedeCode, ok: true });
      console.log(`✅ Variación imagen actualizada en sede ${sedeCode} (parent=${parentId}, var=${varId})`);
    } catch (error) {
      const msg = error.response?.data?.message || error.message;
      console.error(`❌ Error variación imagen en sede ${sedeCode}:`, msg);
      sedeResults.push({ sede: sedeCode, ok: false, reason: msg });
    }
  }

  const pvResult = sedeResults.find(r => r.sede === "PV001");
  if (!pvResult?.ok) {
    throw new Error("Error actualizando variación en PV001");
  }

  return { ok: true, sedeResults };
}

/**
 * Sincronizar precio de una variación en WooCommerce (multi-sede)
 */
export async function syncVariationPriceInWoo(parentWooId, variationId, price) {
  if (!parentWooId || !variationId || price === undefined) throw new Error("Parámetros requeridos");

  const payload = { regular_price: String(price) };

  // Obtener SKU del producto padre para buscarlo en otras sedes
  const { data: prodRow } = await supabase
    .from("ecommerce_products")
    .select("item")
    .eq("woo_product_id", parentWooId)
    .maybeSingle();
  const sku = prodRow?.item;

  // Obtener atributos de la variación en PV001 para hacer match en otras sedes
  const { data: allVars } = await getProductVariations(parentWooId);
  const pvVariation = allVars.find(v => v.id === Number(variationId));
  if (!pvVariation) throw new Error("Variación no encontrada en PV001");
  const targetAttrs = pvVariation.attributes || [];

  const allClients = await getAllSedeWooClients();
  const sedeResults = [];

  for (const [sedeCode, client] of allClients.entries()) {
    try {
      let parentId = sedeCode === "PV001" ? Number(parentWooId) : null;

      if (!parentId && sku) {
        const searchRes = await client.get("/products", { params: { sku } });
        parentId = searchRes.data[0]?.id;
      }
      if (!parentId) {
        sedeResults.push({ sede: sedeCode, ok: false, reason: "Producto no encontrado" });
        continue;
      }

      let varId = sedeCode === "PV001" ? Number(variationId) : null;

      if (!varId) {
        const varsRes = await client.get(`/products/${parentId}/variations`, { params: { per_page: 100 } });
        const match = varsRes.data.find(v =>
          targetAttrs.every(ta => v.attributes?.some(va => va.name === ta.name && va.option === ta.option))
        );
        varId = match?.id;
      }
      if (!varId) {
        sedeResults.push({ sede: sedeCode, ok: false, reason: "Variación no encontrada" });
        continue;
      }

      await client.put(`/products/${parentId}/variations/${varId}`, payload);
      sedeResults.push({ sede: sedeCode, ok: true });
      console.log(`✅ Variación precio actualizado en sede ${sedeCode} (parent=${parentId}, var=${varId}, price=${price})`);
    } catch (error) {
      const msg = error.response?.data?.message || error.message;
      console.error(`❌ Error variación precio en sede ${sedeCode}:`, msg);
      sedeResults.push({ sede: sedeCode, ok: false, reason: msg });
    }
  }

  const pvResult = sedeResults.find(r => r.sede === "PV001");
  if (!pvResult?.ok) {
    throw new Error("Error actualizando variación en PV001");
  }

  return { ok: true, sedeResults };
}

export async function updateProductInWoo(wooId, data) {
  // data: { name, image_url, price, status }
  if (!wooId) throw new Error("ID de Woo requerido");

  const payload = {};
  if (data.name) payload.name = data.name;
  
  if (data.price !== undefined) {
    payload.regular_price = String(data.price);
  }
  
  if (data.stock_quantity !== undefined) {
    payload.stock_quantity = toWooStock(data.stock_quantity);
    payload.manage_stock = true;
  }

  // Manejo de Imágenes (Múltiples) — Soporte mixto: {id,src} (existentes) y strings (nuevas)
  if (Array.isArray(data.images)) {
    if (data.images.length === 0) {
      // Array vacío explícito: el usuario borró todas las imágenes → limpiar en WooCommerce
      payload.images = [];
    } else {
      const mapped = data.images
        .filter(img => img)
        .map(img => {
          // Imagen existente de WooCommerce: conservar por ID (NO re-sube)
          if (typeof img === 'object' && img.id) return { id: img.id };
          // URL nueva (string): WC la descargará
          if (typeof img === 'string' && img.trim().length > 0) return { src: img.trim() };
          // Objeto sin id pero con src (fallback)
          if (typeof img === 'object' && img.src) return { src: img.src.trim() };
          return null;
        })
        .filter(Boolean);
      if (mapped.length > 0) payload.images = mapped;
    }
  } else if (data.image_url && typeof data.image_url === 'string' && data.image_url.trim().length > 0) {
    payload.images = [{ src: data.image_url.trim() }];
  }

  // Manejo de Categorías (Array de IDs) - Convertir a número estricto
  if (data.categories && Array.isArray(data.categories)) {
      // Woo espera: categories: [ { id: 10 }, { id: 15 } ] y el id tipo entero
      payload.categories = data.categories.map(id => ({ id: Number(id) }));
  }

  // Manejo de Etiquetas/Marcas (Array de IDs)
  if (data.tags && Array.isArray(data.tags)) {
      // Woo espera: tags: [ { id: 10 }, { id: 15 } ] y el id tipo entero
      payload.tags = data.tags.map(id => ({ id: Number(id) }));
  }

  // Manejo de Brands (Taxonomía personalizada)
  if (data.brands && Array.isArray(data.brands)) {
      payload.brands = data.brands.map(id => ({ id: Number(id) }));
  }

  // Manejo de PUM (Precio por Unidad de Medida) via meta_data
  if (data.pum_qty !== undefined || data.pum_unit !== undefined) {
      const pumMeta = [];
      if (data.pum_qty !== undefined) {
          pumMeta.push({ key: "pum_qty", value: String(data.pum_qty) });
          pumMeta.push({ key: "_pum_qty", value: String(data.pum_qty) });
      }
      if (data.pum_unit !== undefined) {
          pumMeta.push({ key: "pum_unit", value: String(data.pum_unit) });
          pumMeta.push({ key: "_pum_unit", value: String(data.pum_unit) });
      }
      payload.meta_data = [...(payload.meta_data || []), ...pumMeta];
  }

  // Determinar si es sync de precio/stock (solo 1 sede) o edición de datos (todas las sedes)
  const isPriceStockOnly = (data.price !== undefined || data.stock_quantity !== undefined)
    && !data.name && !data.images && !data.image_url && !data.categories && !data.tags && !data.brands
    && data.pum_qty === undefined && data.pum_unit === undefined;

  let wooResponse;
  const sedeResults = [];

  // Obtener SKU del producto para buscarlo en otras sedes
  const { data: prodRow } = await supabase
    .from("ecommerce_products")
    .select("item")
    .eq("woo_product_id", wooId)
    .maybeSingle();
  const sku = prodRow?.item;

  if (isPriceStockOnly && data.sede) {
    // ══ Sync precio/stock → SOLO la sede indicada ══
    const client = await getWooClientForSede(data.sede);
    if (!client) throw new Error(`No se pudo obtener cliente WC para sede ${data.sede}`);

    let productId = data.sede === "PV001" ? wooId : null;
    if (!productId && sku) {
      const searchRes = await client.get("/products", { params: { sku } });
      if (searchRes.data.length > 0) productId = searchRes.data[0].id;
    }
    if (!productId) throw new Error(`Producto SKU ${sku} no encontrado en sede ${data.sede}`);

    const response = await client.put(`/products/${productId}`, payload);
    wooResponse = response.data;
    sedeResults.push({ sede: data.sede, ok: true });
    console.log(`✅ Precio/stock sincronizado en sede ${data.sede} (id=${productId})`);
  } else {
    // ══ Edición de datos del producto → TODAS las sedes EN PARALELO ══
    const allClients = await getAllSedeWooClients();

    // Payload para sedes no-PV001: extraer URLs de las imágenes originales (no IDs de PV001)
    const payloadOtherSedes = { ...payload };
    if (Array.isArray(data.images) && data.images.length === 0) {
      // Galería vaciada explícitamente: limpiar también en las demás sedes,
      // si no PV001 queda sin imagen y el resto con la vieja
      payloadOtherSedes.images = [];
    } else if (data.images && Array.isArray(data.images) && data.images.length > 0) {
      const otherSedeImages = data.images
        .filter(img => img)
        .map(img => {
          if (typeof img === 'string' && img.trim().length > 0) return { src: img.trim() };
          if (typeof img === 'object' && img.src) return { src: img.src.trim() };
          return null;
        })
        .filter(Boolean);
      if (otherSedeImages.length > 0) {
        payloadOtherSedes.images = otherSedeImages;
      } else {
        delete payloadOtherSedes.images;
      }
    } else {
      delete payloadOtherSedes.images;
    }

    const updatePromises = [...allClients.entries()].map(async ([sedeCode, client]) => {
      try {
        let productId = null;
        if (sedeCode === "PV001") {
          productId = wooId;
        } else if (sku) {
          const searchRes = await client.get("/products", { params: { sku } });
          if (searchRes.data.length > 0) productId = searchRes.data[0].id;
        }

        if (productId) {
          const sedePayload = sedeCode === "PV001" ? payload : { ...payloadOtherSedes };
          
          if (sedeCode !== "PV001" && sedePayload.categories && sedePayload.categories.length > 0) {
              const mappedCats = await mapCategoryIdsToSede(sedePayload.categories, sedeCode, client);
              if (mappedCats.length > 0) sedePayload.categories = mappedCats;
              else delete sedePayload.categories; // Si no encuentra mapeo, no enviar categorias erróneas
          }

          const response = await client.put(`/products/${productId}`, sedePayload);
          console.log(`✅ Producto actualizado en sede ${sedeCode} (id=${productId})`);
          return { sede: sedeCode, ok: true, response: sedeCode === "PV001" ? response.data : null };
        }
        return { sede: sedeCode, ok: false, reason: "SKU no encontrado" };
      } catch (error) {
        const msg = error.response?.data?.message || error.message;
        console.error(`❌ Error actualizando en sede ${sedeCode}:`, msg);
        return { sede: sedeCode, ok: false, reason: msg };
      }
    });

    const results = await Promise.allSettled(updatePromises);
    for (const r of results) {
      const val = r.status === 'fulfilled' ? r.value : { sede: '?', ok: false, reason: r.reason?.message };
      sedeResults.push(val);
      if (val.sede === "PV001" && val.response) wooResponse = val.response;
      if (val.sede === "PV001" && !val.ok) {
        throw new Error(`WooCommerce rechazó la actualización: ${val.reason}`);
      }
    }
  }

  console.log("📊 Resultado sync multi-sede:", sedeResults);

  // 2. Update Local Mirror
  const updateLocal = {};
  if (data.images && data.images.length > 0) {
    const first = data.images[0];
    updateLocal.image_url = typeof first === 'string' ? first : (first?.src || "");
  } else if (Array.isArray(data.images)) {
    // Galería vaciada: no dejar la URL vieja en el espejo local (el gestor seguiría mostrándola)
    updateLocal.image_url = null;
  } else if (data.image_url) updateLocal.image_url = data.image_url;
  if (data.name) updateLocal.woo_name = data.name; 
  
  // FIX: Guardar categorías y tags en local desde la RESPUESTA de Woo
  if (wooResponse) {
      if (wooResponse.categories && Array.isArray(wooResponse.categories)) {
          updateLocal.woo_category_names = wooResponse.categories.map(c => c.name).join(", ");
      }
      if (wooResponse.tags && Array.isArray(wooResponse.tags)) {
          updateLocal.woo_tag_names = wooResponse.tags.map(t => t.name).join(", ");
      }
  }
  
  if (typeof data.active === 'boolean') {
    updateLocal.ecommerce_active = data.active;
    updateLocal.woo_status = data.active ? 'publish' : 'draft';
  }

  if (Object.keys(updateLocal).length > 0) {
    updateLocal.last_sync = new Date();
    await supabase.from("ecommerce_products").update(updateLocal).eq("woo_product_id", wooId);
  }

  // Invalidar caché para que el siguiente request refleje los cambios
  invalidateCatalogCache();

  return { ok: true };
}

// ══════════════════════════════════════════════════════════════
// PRODUCTOS POR PESO (fruver, carnes): Kg y 500g
// Mismo modelo que los pesables existentes (ej: TOMATE DE ARBOL OFERTA 188441):
//   producto VARIABLE + atributo global "Unidad de medida (Aproximado)"
//   (pa_unidad-de-medida-aproximado). Los términos NO son iguales en todas las tiendas:
//   Copacabana: "Kg" (slug kg) y "500g" (slug lb) · Girardota/Barbosa/Villahermosa: "Kg" (slug kl) y "500gr" (slug lb)
//   variación Kg   → SKU {item}KL, precio SIESA del kilo,  inventario en kilos
//   variación 500g → SKU {item}LB, mitad del precio del kilo, el doble de inventario
// ══════════════════════════════════════════════════════════════
const WEIGHT_ATTR_SLUG = "pa_unidad-de-medida-aproximado";
const KG_UNITS = ["KL", "KG", "KGM"];
const UND_UNITS = ["UND", "UN", "UNID", "UNIDAD"];
const _weightAttrCache = new Map(); // sedeCode → { id, kgName, lbName, time }

/** ¿SIESA vende este ítem por kilo? → { pesable, kgPrice, unidades } */
export async function getSiesaWeightInfo({ item, lista = "P01" }) {
  const all = (await getAllPricesForItem({ item: String(item), sedeLista: lista }).catch(() => null)) || {};
  const unidades = Object.keys(all);
  const kgUnit = unidades.find(u => KG_UNITS.includes(u.toUpperCase()));
  const hasUnd = unidades.some(u => UND_UNITS.includes(u.toUpperCase()));
  return {
    pesable: !!kgUnit && !hasUnd,
    kgPrice: kgUnit ? Number(all[kgUnit]?.precio) || null : null,
    unidades,
  };
}

/** Atributo "Unidad de medida (Aproximado)" y sus términos Kg / 500g en una tienda. */
async function getWeightAttribute(client, sedeCode) {
  const cached = _weightAttrCache.get(sedeCode);
  if (cached && Date.now() - cached.time < 60 * 60 * 1000) return cached;
  const attrs = (await client.get("/products/attributes")).data || [];
  const attr = attrs.find(a => a.slug === WEIGHT_ATTR_SLUG || `pa_${a.slug}` === WEIGHT_ATTR_SLUG);
  if (!attr) throw new Error(`La tienda ${sedeCode} no tiene el atributo "Unidad de medida (Aproximado)"`);
  const terms = (await client.get(`/products/attributes/${attr.id}/terms`, { params: { per_page: 100 } })).data || [];
  const norm = (v) => String(v || "").toLowerCase().replace(/\s+/g, "");
  const kg = terms.find(t => ["kg", "kl", "kilo", "kilogramo"].includes(norm(t.slug)))
    || terms.find(t => ["kg", "kilo", "kilogramo"].includes(norm(t.name)));
  const lb = terms.find(t => ["lb", "libra", "500g", "500gr"].includes(norm(t.slug)))
    || terms.find(t => ["500g", "500gr", "libra", "lb"].includes(norm(t.name)));
  if (!kg || !lb) throw new Error(`En ${sedeCode} faltan los términos Kg / 500g del atributo de unidad de medida`);
  const info = { id: attr.id, kgName: kg.name, lbName: lb.name, time: Date.now() };
  _weightAttrCache.set(sedeCode, info);
  return info;
}

/**
 * Deja un producto (simple o variable) como pesable en UNA tienda: lo vuelve variable con
 * el atributo de unidad de medida y crea/actualiza las variaciones Kg ({item}KL) y 500g ({item}LB).
 * No toca nombre, fotos, categorías ni estado (publicado/borrador).
 */
async function ensureWeighedProduct(client, sedeCode, productId, item, { kgPrice, kgStock }) {
  const sku = String(item).trim();
  const attr = await getWeightAttribute(client, sedeCode);
  const product = (await client.get(`/products/${productId}`)).data;

  // Precio del kilo: SIESA; si no hay, el precio que ya tenía el producto
  const priceKg = Number(kgPrice) > 0 ? Math.round(Number(kgPrice)) : Math.round(Number(product.regular_price || product.price) || 0);
  if (!(priceKg > 0)) throw new Error(`Sin precio por kilo para ${sku} en ${sedeCode}`);

  // 1) Padre: variable + atributo (conservando otros atributos que tenga)
  const otherAttrs = (product.attributes || [])
    .filter(a => a.id !== attr.id)
    .map(a => ({ id: a.id, name: a.id ? undefined : a.name, options: a.options, visible: a.visible, variation: a.variation }));
  await client.put(`/products/${productId}`, {
    type: "variable",
    manage_stock: false,
    regular_price: "",
    sale_price: "",
    attributes: [...otherAttrs, { id: attr.id, visible: true, variation: true, options: [attr.kgName, attr.lbName] }],
    default_attributes: [{ id: attr.id, option: attr.kgName }],
  });

  // 2) Variaciones Kg y 500g
  const existing = (await client.get(`/products/${productId}/variations`, { params: { per_page: 100 } })).data || [];
  const bySku = (suffixes) => existing.find(v => suffixes.some(suf => String(v.sku || "").toUpperCase() === `${sku}${suf}`.toUpperCase()));
  const kgVar = bySku(["KL", "KG"]);
  const lbVar = bySku(["LB"]);

  const kgData = {
    regular_price: String(priceKg),
    manage_stock: true,
    stock_quantity: toWooStock(kgStock),
    attributes: [{ id: attr.id, option: attr.kgName }],
  };
  const lbData = {
    regular_price: String(Math.round(priceKg / 2)),
    manage_stock: true,
    stock_quantity: toWooStock(Number(kgStock) * 2),
    attributes: [{ id: attr.id, option: attr.lbName }],
  };

  const batch = { create: [], update: [] };
  if (kgVar) batch.update.push({ id: kgVar.id, ...kgData }); else batch.create.push({ sku: `${sku}KL`, ...kgData });
  if (lbVar) batch.update.push({ id: lbVar.id, ...lbData }); else batch.create.push({ sku: `${sku}LB`, ...lbData });
  const res = (await client.post(`/products/${productId}/variations/batch`, batch)).data || {};
  const errors = [...(res.create || []), ...(res.update || [])].filter(v => v?.error).map(v => v.error.message);
  if (errors.length) throw new Error(errors.join(" | "));

  console.log(`⚖️ ${sku} pesable en ${sedeCode} (woo_id=${productId}): Kg $${priceKg} / 500g $${Math.round(priceKg / 2)}, stock ${toWooStock(kgStock)} kg`);
  return { kgPrice: priceKg, lbPrice: Math.round(priceKg / 2), stockKg: toWooStock(kgStock) };
}

/** Precio del kilo e inventario (kg) de SIESA para una sede. */
async function getSiesaKgData(item, sedeCode, lista) {
  const [info, stock] = await Promise.all([
    getSiesaWeightInfo({ item, lista }),
    getLiveStockForItem({ item, sede: sedeCode }).catch(() => null),
  ]);
  const kgStock = stock?.disponible ?? stock?.existencia ?? 0;
  return { kgPrice: info.kgPrice, kgStock };
}

/**
 * Convierte un producto YA creado (simple, por unidad) a pesable Kg / 500g en TODAS
 * las tiendas donde exista. Conserva nombre, fotos, categorías y si está publicado o no.
 */
export async function convertProductToWeight(item) {
  const sku = String(item).trim();
  const clients = await getAllSedeWooClients();
  const { data: sedesConfig } = await supabase.from("wc_sedes").select("codigo_siesa, lista_precio").eq("activa", true);
  const listaMap = Object.fromEntries((sedesConfig || []).map(s => [s.codigo_siesa, s.lista_precio]));

  const results = await Promise.all([...clients.entries()].map(async ([sedeCode, client]) => {
    try {
      const existing = await findExistingProductBySku(client, sku);
      if (!existing) return { sede: sedeCode, ok: true, skipped: true, reason: "No existe en esta tienda" };
      const kg = await getSiesaKgData(sku, sedeCode, listaMap[sedeCode] || (sedeCode === "PV001" ? "P01" : "GRAL"));
      const r = await ensureWeighedProduct(client, sedeCode, existing.id, sku, kg);
      return { sede: sedeCode, ok: true, ...r };
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      console.error(`❌ Convertir a peso ${sku} en ${sedeCode}:`, msg);
      return { sede: sedeCode, ok: false, reason: msg };
    }
  }));

  invalidateCatalogCache();
  const failed = results.filter(r => !r.ok);
  return {
    ok: results.some(r => r.ok && !r.skipped),
    results,
    message: failed.length ? `No se pudo convertir en: ${failed.map(f => `${f.sede} (${f.reason})`).join("; ")}` : undefined,
  };
}

export async function createProductInWoo(data) {
  // data: { name, sku, description, price, image_url, categories, tags, brands }
  try {
      // 🚀 SIESA PRE-FETCH: Buscar precio/stock real en PV001 para que nazca vivo
      let initialStock = 0;
      let initialPrice = data.price; // Fallback al del formulario

      try {
          // Dinámico: usar sede/lista del request, fallback a PV001/P01
          const SEDE_INIT = data.sede || "PV001";
          const LISTA_INIT = data.lista || "P01";
          
          console.log(`🔌 Pre-cargando Siesa para ${data.sku} en ${SEDE_INIT}...`);
          
          const [liveStockVal, livePriceVal] = await Promise.all([
             getLiveStockForItem({ item: data.sku, sede: SEDE_INIT }),
             getLivePriceForItem({ item: data.sku, sedeLista: LISTA_INIT })
          ]);

          // Si Siesa responde, usamos esos valores
          // FIX: Siesa devuelve Objetos, extraer valores numéricos
          if (liveStockVal && typeof liveStockVal.disponible === 'number') {
             initialStock = liveStockVal.disponible;
          } else if (liveStockVal && typeof liveStockVal.existencia === 'number') {
             initialStock = liveStockVal.existencia;
          }

          if (livePriceVal && typeof livePriceVal.precio === 'number') {
             initialPrice = livePriceVal.precio;
          }

          console.log(`✅ Siesa respondió: StockObj=${JSON.stringify(liveStockVal)}, PriceObj=${JSON.stringify(livePriceVal)}`);
          console.log(`👉 Usando: Stock=${initialStock}, Price=${initialPrice}`);

      } catch (siesaErr) {
          console.warn("⚠️ Falló lectura Siesa pre-creación, usando defaults:", siesaErr.message);
      }

      // ¿En qué sedes queda ACTIVO (publicado)? "todas" | ["PV001", ...]
      // En las demás sedes el producto se crea como BORRADOR (oculto), para que luego
      // se pueda activar desde el catálogo sin tener que crearlo de nuevo.
      // Sin el campo (versiones anteriores del Gestor) se mantiene el comportamiento de antes: todas.
      const activarEn = Array.isArray(data.activar_en) && data.activar_en.length > 0 ? data.activar_en.map(String) : "todas";
      const isSelected = (code) => activarEn === "todas" || activarEn.includes(code);

      const payload = {
          name: data.name,
          type: 'simple',
          status: 'publish', // Se ajusta por sede según activar_en
          catalog_visibility: 'visible', // Forzar visibilidad
          sku: data.sku, 
          description: data.description || '',
          short_description: data.short_description || '',
          manage_stock: true,
          // Si el stock es 0, Woo lo oculta por defecto en muchas configs.
          stock_quantity: toWooStock(initialStock), 
          regular_price: initialPrice ? String(initialPrice) : undefined
      };

      // Imagen (soporte mixto: strings y {id, src} objetos)
      if (data.images && Array.isArray(data.images) && data.images.length > 0) {
          const mapped = data.images
            .filter(img => img)
            .map(img => {
              if (typeof img === 'string' && img.trim().length > 0) return { src: img.trim() };
              if (typeof img === 'object' && img.src) return { src: img.src.trim() };
              return null;
            })
            .filter(Boolean);
          if (mapped.length > 0) {
              payload.images = mapped;
          }
      } else if (data.image_url && typeof data.image_url === 'string' && data.image_url.trim().length > 0) {
          payload.images = [{ src: data.image_url.trim() }];
      }

      // Categorías - WooCommerce REST API requiere que el id sea Number, no string
      if (data.categories && Array.isArray(data.categories)) {
          payload.categories = data.categories.map(id => ({ id: Number(id) }));
      }

      // Tags estándar
      if (data.tags && Array.isArray(data.tags)) {
        payload.tags = data.tags.map(id => ({ id: Number(id) }));
      }
      
      // Brands
      if (data.brands && Array.isArray(data.brands)) {
           payload.brands = data.brands.map(id => ({ id: Number(id) }));
      }

      // PUM (Precio por Unidad de Medida) via meta_data
      if (data.pum_qty || data.pum_unit) {
          const pumMeta = [];
          if (data.pum_qty) {
              pumMeta.push({ key: "pum_qty", value: String(data.pum_qty) });
              pumMeta.push({ key: "_pum_qty", value: String(data.pum_qty) });
          }
          if (data.pum_unit) {
              pumMeta.push({ key: "pum_unit", value: String(data.pum_unit) });
              pumMeta.push({ key: "_pum_unit", value: String(data.pum_unit) });
          }
          payload.meta_data = [...(payload.meta_data || []), ...pumMeta];
      }

      // Crear en PV001, o vincular si ya existe (con o sin sufijo de unidad)
      const pvSelected = isSelected("PV001");
      const pvResult = await createOrLinkProductInSede(
        wooApi, "PV001", { ...payload, status: pvSelected ? "publish" : "draft" }, data.sku,
        { keepExistingStatus: !pvSelected }
      );
      const response = { data: pvResult.data };
      const newWooId = pvResult.id;

      // Venta por peso (Kg y 500g): "peso" | "unidad". Sin el campo → por unidad, como antes.
      const porPeso = data.venta === "peso";
      const weightErrors = [];
      if (porPeso) {
        try {
          const kg = await getSiesaKgData(data.sku, "PV001", data.lista || "P01");
          await ensureWeighedProduct(wooApi, "PV001", newWooId, data.sku, kg);
        } catch (err) {
          weightErrors.push(`PV001: ${err.response?.data?.message || err.message}`);
        }
      }

      console.log(`✅ Producto ${pvResult.action === "created" ? "creado" : "vinculado"} en PV001: ${newWooId} - ${response.data.name}`);

      // ══════════════════════════════════════════════════════════════
      // CREAR EN TODAS LAS SEDES con precio/stock respectivo
      // ══════════════════════════════════════════════════════════════
      const allClients = await getAllSedeWooClients();
      const { data: sedesConfig } = await supabase
        .from("wc_sedes")
        .select("codigo_siesa, lista_precio")
        .eq("activa", true);
      const sedeListaMap = {};
      (sedesConfig || []).forEach(s => { sedeListaMap[s.codigo_siesa] = s.lista_precio; });

      const sedeCreateResults = [{ sede: "PV001", ok: true, id: newWooId, action: pvResult.action, activa: pvSelected }];
      // Solo se escribe el estado de las sedes que cambian: elegidas → true; creadas como borrador → false.
      // Si ya existía en una sede no elegida, se respeta lo que tenía.
      const activeSedes = {};
      if (pvSelected) activeSedes.PV001 = true;
      else if (pvResult.action === "created") activeSedes.PV001 = false;

      // Crear en paralelo en las otras sedes
      const otherSedes = [...allClients.entries()].filter(([code]) => code !== "PV001");
      if (otherSedes.length > 0) {
        const createPromises = otherSedes.map(async ([sedeCode, client]) => {
          try {
            // Obtener precio/stock de SIESA para esta sede
            const lista = sedeListaMap[sedeCode] || "GRAL";
            const [sedeStock, sedePrice] = await Promise.all([
              getLiveStockForItem({ item: data.sku, sede: sedeCode }).catch(() => null),
              getLivePriceForItem({ item: data.sku, sedeLista: lista }).catch(() => null)
            ]);

            let sStock = 0;
            if (sedeStock?.disponible != null) sStock = sedeStock.disponible;
            else if (sedeStock?.existencia != null) sStock = sedeStock.existencia;

            const sPrice = sedePrice?.precio ?? initialPrice;

            const selected = isSelected(sedeCode);
            const sedePayload = {
              ...payload,
              status: selected ? "publish" : "draft",
              stock_quantity: toWooStock(sStock),
              regular_price: sPrice ? String(sPrice) : undefined
            };

            // Mapear categorías para la sede actual basado en nombres de PV001
            if (sedePayload.categories && sedePayload.categories.length > 0) {
              const mappedCats = await mapCategoryIdsToSede(sedePayload.categories, sedeCode, client);
              if (mappedCats.length > 0) sedePayload.categories = mappedCats;
              else delete sedePayload.categories; // evitar fallback por defecto si no mapea
            }

            const sedeRes = await createOrLinkProductInSede(client, sedeCode, sedePayload, data.sku, { keepExistingStatus: !selected });
            if (porPeso) {
              try {
                await ensureWeighedProduct(client, sedeCode, sedeRes.id, data.sku, await getSiesaKgData(data.sku, sedeCode, lista));
              } catch (err) {
                weightErrors.push(`${sedeCode}: ${err.response?.data?.message || err.message}`);
              }
            }
            console.log(`✅ Producto ${sedeRes.action === "created" ? "creado" : "vinculado"} en sede ${sedeCode}: ${sedeRes.id} (${selected ? "publicado" : "borrador"}, stock=${sStock}, price=${sPrice})`);
            if (selected) activeSedes[sedeCode] = true;
            else if (sedeRes.action === "created") activeSedes[sedeCode] = false;
            return { sede: sedeCode, ok: true, id: sedeRes.id, action: sedeRes.action, activa: selected };
          } catch (err) {
            const msg = err.response?.data?.message || err.message;
            console.error(`❌ Error creando en sede ${sedeCode}:`, msg);
            return { sede: sedeCode, ok: false, reason: msg };
          }
        });

        const results = await Promise.allSettled(createPromises);
        for (const r of results) {
          sedeCreateResults.push(r.status === 'fulfilled' ? r.value : { sede: '?', ok: false });
        }
      }

      console.log("📊 Creación multi-sede:", sedeCreateResults);
      
      // REGISTRAR EN SUPABASE PARA VINCULARLO INMEDIATAMENTE
      const { data: existing } = await supabase.from("ecommerce_products").select("*").eq("item", data.sku).single();
      
      let catNames = null;
      let tagNames = null;
      if (response.data.categories && Array.isArray(response.data.categories)) {
          catNames = response.data.categories.map(c => c.name).join(", ");
      }
      if (response.data.tags && Array.isArray(response.data.tags)) {
          tagNames = response.data.tags.map(t => t.name).join(", ");
      }

      // Merge active_sedes con lo que ya había registrado
      const mergedSedes = { ...(existing?.active_sedes || {}), ...activeSedes };
      const anyActive = Object.values(mergedSedes).some(v => v === true);

      if (existing) {
          await supabase.from("ecommerce_products").update({
              woo_product_id: newWooId,
              woo_status: anyActive ? 'publish' : 'draft',
              ecommerce_active: anyActive,
              active_sedes: mergedSedes,
              last_sync: new Date(),
              image_url: data.image_url || existing.image_url,
              woo_category_names: catNames,
              woo_tag_names: tagNames
          }).eq("item", data.sku);
      } else {
          await supabase.from("ecommerce_products").insert({
              item: data.sku,
              woo_product_id: newWooId,
              woo_status: anyActive ? 'publish' : 'draft',
              ecommerce_active: anyActive,
              active_sedes: mergedSedes,
              last_sync: new Date(),
              image_url: data.image_url,
              woo_category_names: catNames,
              woo_tag_names: tagNames
          });
      }

      invalidateCatalogCache();

      return {
          ok: true,
          data: response.data,
          action: pvResult.action, // "created" | "linked"
          active_sedes: mergedSedes,
          venta: porPeso ? "peso" : "unidad",
          weight_errors: weightErrors,
          sedeResults: sedeCreateResults
      };

  } catch (error) {
      const woo = error.response?.data;
      console.error("Error creando producto en Woo:", woo || error.message);
      // Mensaje legible para el Gestor (antes solo llegaba "Request failed with status code 400")
      error.userMessage = await explainWooCreateError(error, data.sku);
      throw error;
  }
}

/**
 * Traduce el error de WooCommerce al crear en PV001 a un mensaje entendible.
 * Caso frecuente: SKU duplicado porque el producto está en la PAPELERA
 * (findExistingProductBySku usa status "any", que en WooCommerce no incluye "trash").
 */
async function explainWooCreateError(error, sku) {
  const woo = error.response?.data;
  if (!woo) return error.message;
  const base = `WooCommerce (PV001): ${woo.message || "error desconocido"}${woo.code ? ` [${woo.code}]` : ""}`;

  if (woo.code === "product_invalid_sku" || /sku/i.test(woo.message || "")) {
    try {
      const res = await wooApi.get("/products", {
        params: { sku: String(sku).trim(), status: "trash", per_page: 5, _fields: "id,sku,name" },
      });
      const trashed = res.data || [];
      if (trashed.length > 0) {
        return `El SKU ${sku} ya existe en la PAPELERA de WooCommerce (PV001, id ${trashed.map(p => p.id).join(", ")}). ` +
          `Restáuralo desde Productos → Papelera, o elimínalo definitivamente, y vuelve a intentar.`;
      }
    } catch { /* si falla el diagnóstico, se devuelve el mensaje de Woo */ }
    return `${base}. El SKU ${sku} ya lo usa otro producto o una variación en WooCommerce.`;
  }
  if (woo.code === "woocommerce_product_image_upload_error" || /imagen|image/i.test(woo.message || "")) {
    return `${base}. WooCommerce no pudo descargar la imagen: prueba quitar la foto, crear el producto y agregarla después.`;
  }
  return base;
}

/**
 * Publica u oculta (draft) un producto en el WooCommerce de UNA sede, buscándolo por SKU.
 * → { ok, found, id }  (found=false si el producto no existe en esa tienda)
 */
async function setProductStatusInSede(client, sedeCode, sku, active) {
  let productId = null;
  try {
    const searchRes = await client.get("/products", { params: { sku } });
    if (searchRes.data.length > 0) productId = searchRes.data[0].id;
  } catch (err) {
    console.error(`Error buscando SKU ${sku} en sede ${sedeCode}:`, err.message);
    return { ok: false, found: false, id: null, error: err.message };
  }
  if (!productId) return { ok: true, found: false, id: null };
  try {
    await client.put(`/products/${productId}`, { status: active ? "publish" : "draft" });
    console.log(`✅ Producto ${sku} → ${active ? 'publish' : 'draft'} en sede ${sedeCode} (woo_id=${productId})`);
    return { ok: true, found: true, id: productId };
  } catch (err) {
    console.error(`Error al toglear producto en sede ${sedeCode}:`, err.message);
    return { ok: false, found: true, id: productId, error: err.message };
  }
}

/**
 * Activa/desactiva un producto en TODAS las sedes con WooCommerce configurado.
 * Sedes donde el producto no existe: se marcan con el estado pedido solo si es desactivar
 * (no está visible allá de todas formas). Sedes donde falla: no se tocan y se reportan.
 */
async function toggleCatalogItemAllSedes({ sku, active, ecommerce }) {
  const clients = await getAllSedeWooClients();
  const results = await Promise.all(
    [...clients.entries()].map(async ([sedeCode, client]) => ({ sede: sedeCode, ...(await setProductStatusInSede(client, sedeCode, sku, active)) }))
  );

  const currentActiveSedes = { ...(ecommerce?.active_sedes || {}) };
  for (const r of results) {
    if (!r.ok) continue;
    if (r.found || !active) currentActiveSedes[r.sede] = active;
  }
  const anySedeActive = Object.values(currentActiveSedes).some(v => v === true);
  const pvId = results.find(r => r.sede === "PV001" && r.id)?.id || ecommerce?.woo_product_id || null;

  const row = {
    woo_status: anySedeActive ? "publish" : "draft",
    ecommerce_active: anySedeActive,
    active_sedes: currentActiveSedes,
    last_sync: new Date(),
  };
  if (!ecommerce) await supabase.from("ecommerce_products").upsert({ item: sku, woo_product_id: pvId, ...row });
  else await supabase.from("ecommerce_products").update(row).eq("item", sku);

  invalidateCatalogCache();

  const failed = results.filter(r => !r.ok).map(r => r.sede);
  return {
    ok: true,
    created: false,
    woo_product_id: pvId,
    active,
    active_sedes: currentActiveSedes,
    wooSyncOk: failed.length === 0,
    sedeResults: results.map(({ sede, ok, found, error }) => ({ sede, ok, found, error })),
    message: failed.length ? `No se pudo actualizar en: ${failed.join(", ")}` : undefined,
  };
}

export async function toggleCatalogItem({ item, active, sedeCode = "PV001", allSedes = false }) {
  const sku = String(item);

  // 1. Buscar en ecommerce_products
  const { data: ecommerce, error: ecommerceError } = await supabase
    .from("ecommerce_products")
    .select("*")
    .eq("item", sku)
    .maybeSingle();

  if (ecommerceError) {
    return { ok: false, message: "Error leyendo ecommerce_products", error: ecommerceError };
  }

  if (allSedes) return toggleCatalogItemAllSedes({ sku, active, ecommerce });

  // Obtener cliente WooCommerce de la sede destino (null si no hay credenciales)
  const sedeWooClient = await getWooClientForSede(sedeCode);
  let wooSyncOk = false;
  let sedeProductId = ecommerce?.woo_product_id || null;

  if (sedeWooClient) {
    // Buscar producto en la sede por SKU
    try {
      const searchRes = await sedeWooClient.get("/products", { params: { sku } });
      if (searchRes.data.length > 0) {
        sedeProductId = searchRes.data[0].id;
      }
    } catch (err) {
      console.error(`Error buscando SKU ${sku} en sede ${sedeCode}:`, err.message);
    }

    // Cambiar estado en el WooCommerce de la sede
    if (sedeProductId) {
      try {
        await sedeWooClient.put(`/products/${sedeProductId}`, {
          status: active ? "publish" : "draft",
        });
        console.log(`✅ Producto ${sku} → ${active ? 'publish' : 'draft'} en sede ${sedeCode} (woo_id=${sedeProductId})`);
        wooSyncOk = true;
      } catch (err) {
        console.error(`Error al toglear producto en sede ${sedeCode}:`, err.message);
      }
    }
  } else {
    console.warn(`⚠️ Sede ${sedeCode} sin credenciales WC. Solo se actualiza Supabase.`);
  }

  // Actualizar Supabase (active_sedes + estado global) SIEMPRE
  const currentActiveSedes = { ...(ecommerce?.active_sedes || {}), [sedeCode]: active };
  const anySedeActive = Object.values(currentActiveSedes).some(v => v === true);

  // Si no existía el registro en ecommerce_products, crearlo
  if (!ecommerce) {
    await supabase.from("ecommerce_products").upsert({
      item: sku,
      woo_product_id: sedeProductId, // ID del woo principal si es PV001
      woo_status: anySedeActive ? "publish" : "draft",
      ecommerce_active: anySedeActive,
      active_sedes: currentActiveSedes,
      last_sync: new Date(),
    });
  } else {
    await supabase.from("ecommerce_products")
      .update({
        woo_status: anySedeActive ? "publish" : "draft",
        ecommerce_active: anySedeActive,
        active_sedes: currentActiveSedes,
        last_sync: new Date(),
      })
      .eq("item", sku);
  }

  invalidateCatalogCache();

  return {
    ok: true,
    created: false,
    woo_product_id: sedeProductId,
    active,
    active_sedes: currentActiveSedes,
    wooSyncOk,
    message: wooSyncOk ? undefined : `Estado guardado en base de datos. Para reflejar en WooCommerce, configura las credenciales de la sede ${sedeCode} en Supabase → wc_sedes.`
  };
}

export async function adoptWooProducts() {
  console.log("🚀 Iniciando sincronización completa de productos Woo");

  // Pre-fetch: obtener sedes activas para incluir active_sedes directamente en el upsert
  const { data: allSedes } = await supabase.from("wc_sedes").select("codigo_siesa").eq("activa", true);
  const allSedesActive = {};
  const allSedesInactive = {};
  (allSedes || []).forEach(s => {
    allSedesActive[s.codigo_siesa] = true;
    allSedesInactive[s.codigo_siesa] = false;
  });
  console.log(`📍 Sedes activas: ${Object.keys(allSedesActive).join(', ')}`);

  // Pre-fetch: items que YA tienen woo_product_id asignado.
  // Estos NO deben tener su active_sedes sobreescrita — el usuario los configuró manualmente.
  const existingLinkedRows = await fetchAllRows("ecommerce_products", "item, woo_product_id, active_sedes, image_url");
  const linkedMap = new Map();
  existingLinkedRows.forEach(r => {
    if (r.woo_product_id != null) {
      linkedMap.set(String(r.item).trim().toUpperCase(), r);
    }
  });
  console.log(`🔗 Productos ya vinculados (active_sedes se preservará): ${linkedMap.size}`);

  // Pre-fetch: IDs de Siesa para matching tolerante a sufijos de unidad
  console.log("📥 Cargando IDs de Siesa para matching tolerante...");
  const siesaIds = new Set();
  {
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data: sData, error: sErr } = await supabase
        .from("items_siesa")
        .select("f120_id")
        .range(from, from + pageSize - 1);
      if (sErr) { console.error("Error cargando Siesa IDs:", sErr.message); break; }
      if (!sData || sData.length === 0) break;
      sData.forEach(r => siesaIds.add(String(r.f120_id).trim().toUpperCase()));
      if (sData.length < pageSize) break;
      from += pageSize;
    }
  }
  console.log(`📥 ${siesaIds.size} IDs de Siesa cargados`);

  let page = 1;
  const perPage = 100;
  let totalProcessed = 0;
  let keepGoing = true;

  // Guardamos TODOS los woo_product_id que existen actualmente en WooCommerce
  const syncedWooIds = new Set();

  while (keepGoing) {
    console.log(`📦 Sincronizando Woo página ${page} (todas los estados)...`);

    // Pedimos TODOS los productos (publish, draft, pending, private)
    // OPTIMIZACIÓN: Solo pedimos id, sku, status, imagenes, categorias, tags
    const res = await wooApi.get("/products", {
      params: {
        per_page: perPage,
        page,
        _fields: "id,sku,status,images,name,categories,tags" 
      }
    });

    const wooProducts = res.data;

    if (!wooProducts || wooProducts.length === 0) {
      keepGoing = false;
      break;
    }

      // Preparamos payload para upsert (insertar o actualizar)
    const payload = [];
    let missingSkuCount = 0;

    for (const p of wooProducts) {
      // ⚠️ CRÍTICO: El SKU debe ser idéntico al ID de Siesa.
      // Si no tiene SKU, usamos el ID, pero eso probablemente no vincule con nada en Siesa.
      let itemKey = p.id; 
      if (p.sku) {
        itemKey = String(p.sku).trim(); // Quitamos espacios accidentales
      } else {
        missingSkuCount++;
      }

      // Aplanar categorías y tags para cache rápida
      const catNames = p.categories?.map(c => c.name).join(", ") || "";
      const tagNames = p.tags?.map(t => t.name).join(", ") || "";

      // Registrar este ID como existente en Woo
      syncedWooIds.add(p.id);

      const itemKeyUpper = String(itemKey).trim().toUpperCase();
      let existingData = linkedMap.get(itemKeyUpper);

      // Si no se encuentra por SKU exacto, probar sin sufijo de unidad
      // (ej: "177924UND" → buscar "177924" en linkedMap)
      if (!existingData) {
        const suffixBase = stripUnitSuffix(itemKeyUpper);
        if (suffixBase) {
          existingData = linkedMap.get(suffixBase);
          if (existingData) {
            console.log(`🔗 "${p.name}" (SKU="${p.sku}") encontrado por SKU base "${suffixBase}" — omitido (ya gestionado)`);
          }
        }
      }

      if (existingData) {
        // 🔒 PROTECCIÓN ESTRICTA DEL GESTOR LOCAL:
        // Si el producto ya existe y está vinculado en Supabase, lo OMITIMOS por completo
        // del payload de sincronización. WooCommerce jamás pisará los datos locales 
        // (nombres, imágenes, activaciones de sedes) de los productos ya gestionados.
        continue;
      }

      // Producto NUEVO (nunca vinculado)
      // Si el SKU tiene un sufijo de unidad y el base existe en Siesa, usar el base limpio
      const suffixBase = stripUnitSuffix(itemKeyUpper);
      if (suffixBase && siesaIds.has(suffixBase)) {
        itemKey = suffixBase;
        console.log(`🔧 SKU "${p.sku}" limpiado a "${suffixBase}" (sufijo de unidad eliminado para nuevo producto)`);
      }

      payload.push({
        item: String(itemKey),
        woo_product_id: p.id,
        woo_status: p.status,
        ecommerce_active: p.status === "publish",
        active_sedes: p.status === "publish" ? allSedesActive : allSedesInactive,
        image_url: p.images?.[0]?.src || null,
        woo_name: p.name,
        woo_category_names: catNames,
        woo_tag_names: tagNames,
        last_sync: new Date().toISOString()
      });
    }

    if (missingSkuCount > 0) {
      console.warn(`⚠️ Alerta: ${missingSkuCount} productos en esta página NO tienen SKU (Se usó ID, posible error de vínculo).`);
    }

    // UPSERT EN BLOQUE
    // Usa "item" (SKU) como clave de conflicto para que al re-subir productos a Woo
    // se actualicen los registros existentes en vez de crear duplicados.
    // Esto cubre el caso donde se borran todos los productos de Woo y se vuelven a crear
    // (nuevos woo_product_id pero mismo SKU).
    const { error: upsertError } = await supabase
      .from("ecommerce_products")
      .upsert(payload, { onConflict: "item" });

    if (upsertError) {
      console.error("❌ Error sync batch:", upsertError);
      // No lanzamos error para no detener todo el proceso, solo logueamos
    } else {
      totalProcessed += payload.length;
      console.log(`✅ Sincronizados ${payload.length} items`);
    }

    // Si Woo devolvió menos de 100, ya no hay más
    if (wooProducts.length < perPage) {
      keepGoing = false;
    } else {
      page++;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // LIMPIEZA: Marcar como inactivos los productos que YA NO existen en WooCommerce
  // Esto resuelve el caso donde se borran productos de Woo pero quedan
  // como "Publicados" en la tabla local ecommerce_products.
  // ═══════════════════════════════════════════════════════════════
  console.log("🧹 Limpiando productos que ya no existen en WooCommerce...");

  // Obtener TODOS los registros locales que tienen woo_product_id asignado
  // Usamos fetchAllRows para paginar y no quedarnos cortos con el límite de Supabase
  let localLinked = [];
  let fetchError = null;
  try {
    localLinked = await fetchAllRows("ecommerce_products", "id, woo_product_id, item");
    // Filtrar solo los que tienen woo_product_id asignado
    localLinked = localLinked.filter((r) => r.woo_product_id != null);
    console.log(`📊 Total registros locales con woo_product_id: ${localLinked.length}`);
  } catch (err) {
    fetchError = err;
  }

  if (fetchError) {
    console.error("❌ Error obteniendo productos locales para limpieza:", fetchError);
  } else {
    // Filtrar los que ya NO están en WooCommerce
    const orphanedRecords = (localLinked || []).filter(
      (r) => !syncedWooIds.has(r.woo_product_id)
    );

    if (orphanedRecords.length > 0) {
      console.log(`🗑️ Encontrados ${orphanedRecords.length} productos huérfanos (ya no existen en Woo). Limpiando...`);

      // Limpiar en lotes de 200 para no sobrecargar Supabase
      const batchSize = 200;
      for (let i = 0; i < orphanedRecords.length; i += batchSize) {
        const batch = orphanedRecords.slice(i, i + batchSize);
        const orphanIds = batch.map((r) => r.id);

        const { error: cleanError } = await supabase
          .from("ecommerce_products")
          .update({
            woo_product_id: null,
            woo_status: null,
            ecommerce_active: false,
            active_sedes: {},
            woo_name: null,
            woo_category_names: null,
            woo_tag_names: null,
            image_url: null,
            last_sync: new Date().toISOString()
          })
          .in("id", orphanIds);

        if (cleanError) {
          console.error(`❌ Error limpiando lote de huérfanos:`, cleanError);
        } else {
          console.log(`✅ Limpiados ${batch.length} productos huérfanos (lote ${Math.floor(i / batchSize) + 1})`);
        }
      }
    } else {
      console.log("✅ No hay productos huérfanos que limpiar");
    }
  }

  console.log("🏁 Sincronización finalizada");
  console.log(`🎉 Total productos procesados: ${totalProcessed}`);

  // Safety net: migrar productos activos que por alguna razón quedaron sin active_sedes
  console.log("🏷️ Verificando active_sedes para productos activos...");
  
  let needsMigration = [];
  try {
    const allActive = await fetchAllRows("ecommerce_products", "item, active_sedes, ecommerce_active");
    needsMigration = allActive.filter(r => 
      r.ecommerce_active === true && 
      (!r.active_sedes || Object.keys(r.active_sedes).length === 0)
    );
  } catch (err) {
    console.error("❌ Error buscando productos sin active_sedes:", err.message);
  }
  
  if (needsMigration.length > 0) {
    const migrateBatch = 200;
    for (let i = 0; i < needsMigration.length; i += migrateBatch) {
      const batch = needsMigration.slice(i, i + migrateBatch);
      const items = batch.map(r => r.item);
      await supabase.from("ecommerce_products")
        .update({ active_sedes: allSedesActive })
        .in("item", items);
    }
    console.log(`✅ Migrados ${needsMigration.length} productos a active_sedes`);
  } else {
    console.log("✅ Todos los productos activos ya tienen active_sedes configurado");
  }

  // Invalidar caché para que la próxima carga refleje los cambios
  invalidateCatalogCache();

  return {
    ok: true,
    processed: totalProcessed,
    cleaned: (localLinked || []).filter((r) => !syncedWooIds.has(r.woo_product_id)).length,
    message: "Sincronización con WooCommerce completada"
  };
}

// =============================================
// SEDES - Lectura de wc_sedes desde Supabase
// =============================================
export async function getSedes() {
  const { data, error } = await supabase
    .from("wc_sedes")
    .select("id, nombre, slug, codigo_siesa, lista_precio")
    .eq("activa", true)
    .order("nombre");

  if (error) throw new Error("Error consultando sedes: " + error.message);
  return { ok: true, sedes: data };
}

export async function getLiveComparison({ sede, page = 1, limit = 20, item }) {
  // 1️⃣ Mapeo sede → lista dinámico desde wc_sedes
  const { data: sedesData } = await supabase
    .from("wc_sedes")
    .select("codigo_siesa, lista_precio")
    .eq("activa", true);

  const sedeMap = {};
  if (sedesData) {
    sedesData.forEach(s => { sedeMap[s.codigo_siesa] = s.lista_precio; });
  }

  const lista = sedeMap[sede] ?? "GRAL";

  // 2️⃣ Query base ecommerce_products
  let query = supabase
    .from("ecommerce_products")
    .select("item, woo_product_id", { count: 'exact' })
    .eq("ecommerce_active", true);

  if (item) {
    query = query.eq("item", String(item));
  }

  const from = (page - 1) * limit;
  const to = from + limit - 1;

  const { data: products, error, count } = await query.range(from, to);

  if (error) {
    throw new Error("Error leyendo ecommerce_products");
  }

  // Si no hay productos, retornar array vacío de una vez
  if (!products || products.length === 0) {
    return { ok: true, data: [] };
  }

  // 1️⃣ Optimización: Traer precios Woo en Batch (de la sede seleccionada)
  const wooIds = products.map((p) => p.woo_product_id);
  const skus = products.map((p) => p.item);
  
  // Para PV001 usamos IDs directos, para otras sedes buscamos por SKU
  let wooDataMap = {};
  let skuWooMap = {};
  if (sede === "PV001" || !sede) {
    wooDataMap = await getWooPricesByIds(wooIds);
  } else {
    skuWooMap = await getWooPricesBySkus(skus, sede);
  }

  // 2️⃣ Optimización: Procesamiento en paralelo con caché Siesa
  // El caché individual de precio/stock (3 min TTL) hace que items ya consultados
  // se resuelvan instantáneamente sin llamar a Siesa de nuevo.
  // Batch de 10 en paralelo (el caché individual absorbe la carga).
  const BATCH_SIZE = 10;
  const results = [];

  for (let i = 0; i < products.length; i += BATCH_SIZE) {
    const batch = products.slice(i, i + BATCH_SIZE);
    
    // Procesar este lote en paralelo
    const batchResults = await Promise.all(
      batch.map(async (p) => {
        // Para PV001: buscar por woo_product_id. Para otras sedes: buscar por SKU
        let wooInfo;
        let sedeWooProductId = p.woo_product_id;
        if (sede === "PV001" || !sede) {
          wooInfo = wooDataMap[p.woo_product_id] || { price: null, stock: null, type: 'simple', variations: [] };
        } else {
          const skuInfo = skuWooMap[p.item] || { price: null, stock: null, woo_product_id: null, type: 'simple', variations: [] };
          wooInfo = skuInfo;
          if (skuInfo.woo_product_id) sedeWooProductId = skuInfo.woo_product_id;
        }
        const productType = wooInfo.type || 'simple';
        const variations = wooInfo.variations || [];
        const isVariable = productType === 'variable' && variations.length > 0;

        // Fetch en paralelo: Siesa Precio(s) + Stock
        const [livePrice, allPrices, stock] = await Promise.all([
          getLivePriceForItem({ item: p.item, sedeLista: lista }).catch((e) => {
             console.error(`❌ Error precio ${p.item}:`, e.message);
             return null;
          }),
          isVariable
            ? getAllPricesForItem({ item: p.item, sedeLista: lista }).catch((e) => {
                console.error(`❌ Error allPrices ${p.item}:`, e.message);
                return {};
              })
            : Promise.resolve({}),
          getLiveStockForItem({ item: p.item, sede }).catch((e) => {
             console.error(`❌ Error stock ${p.item}:`, e.message);
             return null;
          }),
        ]);

        const siesaPrice =
          livePrice && typeof livePrice.precio === "number" && livePrice.precio > 0
            ? livePrice.precio
            : null;

        const wooPrice = wooInfo.price;
        const wooStock = wooInfo.stock;

        let priceStatus = "OK";
        let priceDiff = null;

        if (!siesaPrice) {
          priceStatus = "NO_EXISTE_EN_SIESA";
        } else if (wooPrice === null) {
          priceStatus = "NO_EXISTE_WOO";
        } else {
          priceDiff = siesaPrice - wooPrice;
          if (priceDiff !== 0) {
            priceStatus = "DIFERENTE";
          }
        }

        // Mapear variaciones con su precio SIESA correspondiente
        const variationRows = variations.map(v => {
          const varName = v.attributes?.map(a => a.option).join(', ') || v.sku || `#${v.id}`;
          // Extraer unidad del SKU: "10550P48" → "P48", "10550UND" → "UND"
          const varUnit = v.sku ? v.sku.replace(p.item, '').trim() : null;
          const unitPrice = varUnit && allPrices[varUnit] ? allPrices[varUnit] : null;
          const varSiesaPrice = unitPrice?.precio ?? null;

          let varStatus = "OK";
          let varDiff = null;
          if (!varSiesaPrice) {
            varStatus = "NO_SIESA";
          } else if (v.price === null || v.price === undefined) {
            varStatus = "NO_WOO";
          } else {
            varDiff = varSiesaPrice - v.price;
            if (varDiff !== 0) varStatus = "DIFERENTE";
          }

          return {
            id: v.id,
            sku: v.sku || '',
            name: varName,
            price: v.price,
            stock: v.stock,
            siesa_price: varSiesaPrice,
            siesa_unit: varUnit || null,
            price_diff: varDiff,
            price_status: varStatus
          };
        });

        // Para variable: el status general incluye variaciones
        const hasVarDiff = variationRows.some(vr => vr.price_status !== 'OK');
        if (isVariable && hasVarDiff && priceStatus === 'OK') {
          priceStatus = 'DIFERENTE';
        }

        return {
          item: p.item,
          woo_product_id: p.woo_product_id,
          woo_price: wooPrice,
          woo_stock: wooStock,
          siesa_price: siesaPrice,
          unidad: livePrice?.unidad ?? null,
          price_diff: priceDiff,
          price_status: priceStatus,
          stock_disponible: stock?.disponible ?? 0,
          stock_existencia: stock?.existencia ?? 0,
          stock_comprometido: stock?.pos ?? 0,
          product_type: productType,
          variations: variationRows
        };
      })
    );

    results.push(...batchResults);

    // 🛑 Pausa reducida entre lotes (el caché individual de Siesa evita llamadas duplicadas)
    if (i + BATCH_SIZE < products.length) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  return {
    ok: true,
    total: count,
    data: results
  };
}

// ═══════════════════════════════════════════════════════════════
// REPORTE DE DIFERENCIAS DE PRECIOS (BULK) — Paginado, optimizado
// productFilter: 'all' | 'simple' | 'variable'
// ═══════════════════════════════════════════════════════════════
export async function getPriceDiffReportPage({ sede, page = 1, limit = 100, productFilter = 'all' }) {
  // 1. Sede → lista de precios
  const { data: sedesData } = await supabase
    .from("wc_sedes")
    .select("codigo_siesa, lista_precio")
    .eq("activa", true);

  const sedeMap = {};
  if (sedesData) {
    sedesData.forEach(s => { sedeMap[s.codigo_siesa] = s.lista_precio; });
  }
  const lista = sedeMap[sede] ?? "GRAL";

  // 2. Productos paginados — solo activos en ecommerce
  const from = (page - 1) * limit;
  const to = from + limit - 1;

  const { data: products, error, count } = await supabase
    .from("ecommerce_products")
    .select("item, woo_product_id, woo_name", { count: 'exact' })
    .eq("ecommerce_active", true)
    .range(from, to);

  if (error) throw new Error("Error leyendo ecommerce_products");

  const totalPages = Math.ceil((count || 0) / limit);

  if (!products || products.length === 0) {
    return { ok: true, data: [], total: count || 0, page, totalPages };
  }

  // 3. WC batch prices (incluye type + variations)
  const wooIds = products.map(p => p.woo_product_id);
  const skus = products.map(p => p.item);

  let wooDataMap = {};
  let skuWooMap = {};
  if (sede === "PV001" || !sede) {
    wooDataMap = await getWooPricesByIds(wooIds);
  } else {
    skuWooMap = await getWooPricesBySkus(skus, sede);
  }

  // 4. Filtrar por tipo de producto DESPUÉS de traer los datos de WC
  let filteredProducts = products;
  if (productFilter === 'simple' || productFilter === 'variable') {
    filteredProducts = products.filter(p => {
      const wInfo = (sede === "PV001" || !sede) ? wooDataMap[p.woo_product_id] : skuWooMap[p.item];
      const pType = wInfo?.type || 'simple';
      return productFilter === 'variable' ? pType === 'variable' : pType !== 'variable';
    });
  }

  // 5. SIESA prices — batches de 15 con stagger anti-429 (escalonado, no burst)
  const BATCH = 15;
  const STAGGER_MS = 80; // Cada request se escala: 0ms, 80ms, 160ms... evita burst
  const results = [];

  for (let i = 0; i < filteredProducts.length; i += BATCH) {
    const batch = filteredProducts.slice(i, i + BATCH);

    const batchResults = await Promise.all(
      batch.map(async (p, idx) => {
        // Escalonar: request 0 sale inmediato, request 1 a 80ms, request 2 a 160ms...
        if (idx > 0) await new Promise(r => setTimeout(r, idx * STAGGER_MS));

        const wInfo = (sede === "PV001" || !sede)
          ? (wooDataMap[p.woo_product_id] || {})
          : (skuWooMap[p.item] || {});
        const pType = wInfo.type || 'simple';
        const variations = wInfo.variations || [];
        const isVariable = pType === 'variable' && variations.length > 0;

        const [livePrice, allPrices] = await Promise.all([
          getLivePriceForItem({ item: p.item, sedeLista: lista }).catch((err) => {
            console.warn(`⚠️ Precio fallido para ${p.item}: ${err.message}`);
            return null;
          }),
          isVariable
            ? getAllPricesForItem({ item: p.item, sedeLista: lista }).catch(() => ({}))
            : Promise.resolve({})
        ]);

        const siesaPrice = livePrice && typeof livePrice.precio === "number" && livePrice.precio > 0
          ? livePrice.precio : null;

        const wooPrice = wInfo.price ?? null;
        const wooStock = wInfo.stock ?? null;

        let status = "OK";
        let diff = null;

        if (!siesaPrice) {
          status = "NO_SIESA";
        } else if (wooPrice === null) {
          status = "NO_WOO";
        } else {
          diff = siesaPrice - wooPrice;
          if (diff !== 0) status = "DIFERENTE";
        }

        // Para productos variables: evaluar cada variación con su precio SIESA por unidad
        const variationRows = variations.map(v => {
          const vName = v.attributes?.map(a => a.option).join(', ') || v.sku || `#${v.id}`;
          const varUnit = v.sku ? v.sku.replace(p.item, '').trim() : null;
          const unitPrice = varUnit && allPrices[varUnit] ? allPrices[varUnit] : null;
          const varSiesaPrice = unitPrice?.precio ?? null;

          let vDiff = null;
          let vStatus = "OK";
          if (!varSiesaPrice) {
            vStatus = "NO_SIESA";
          } else {
            vDiff = varSiesaPrice - (v.price || 0);
            if (vDiff !== 0) vStatus = "DIFERENTE";
          }
          return {
            id: v.id,
            sku: v.sku || '',
            name: vName,
            woo_price: v.price,
            siesa_price: varSiesaPrice,
            siesa_unit: varUnit || null,
            diff: vDiff,
            status: vStatus,
            woo_stock: v.stock
          };
        });

        // Para reporte "variable": un producto es diff si el padre O alguna variación difiere
        const hasVarDiff = variationRows.some(vr => vr.status !== 'OK');

        return {
          item: p.item,
          nombre: p.woo_name || '',
          siesa_price: siesaPrice,
          woo_price: wooPrice,
          diff,
          status,
          unidad: livePrice?.unidad ?? null,
          woo_stock: wooStock,
          product_type: pType,
          variations: variationRows,
          _hasAnyDiff: status !== 'OK' || hasVarDiff
        };
      })
    );

    results.push(...batchResults);

    // Pausa mínima entre batches — el stagger ya distribuye la carga
    if (i + BATCH < filteredProducts.length) {
      await new Promise(r => setTimeout(r, 100));
    }
  }

  return {
    ok: true,
    total: count || 0,
    page,
    totalPages,
    filteredCount: filteredProducts.length,
    data: results
  };
}
