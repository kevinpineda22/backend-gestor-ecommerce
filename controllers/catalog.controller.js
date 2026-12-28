import * as catalogService from "../services/catalog.service.js";
import * as wooService from "../services/woo.service.js"; 


export async function getWooDetailsBatch(req, res) {
  const { ids } = req.body;
  
  if (!ids || !Array.isArray(ids)) {
     return res.status(400).json({ ok: false, message: "ids array required" });
  }

  try {
     const data = await wooService.getWooDetailsByIds(ids);
     return res.json({ ok: true, data });
  } catch (err) {
     return res.status(500).json({ ok: false, message: err.message });
  }
}

/**
 * Listar catálogo unificado
 */
export async function listCatalog(req, res) {
  const page = Number(req.query.page) || 1;
  const pageSize = Number(req.query.pageSize) || 20;
  const search = req.query.search || "";
  const filter = req.query.filter || "all";
  const exactSearch = req.query.exactSearch === "true";
  const sedeCode = req.query.sede || "";

  const result = await catalogService.getCatalogPaginated({ page, pageSize, search, filter, exactSearch, sedeCode });

  if (!result.ok) {
    return res.status(500).json(result);
  }

  return res.status(200).json(result);
}

/**
 * Activar / desactivar producto en ecommerce
 */
export async function toggleItem(req, res) {
  const { item, active, sede, todas } = req.body;

  if (!item || typeof active !== "boolean") {
    return res.status(400).json({
      ok: false,
      message: "item y active son obligatorios",
    });
  }

  // todas=true → aplica el cambio en todas las sedes (ej: desactivar en todas)
  const result = await catalogService.toggleCatalogItem({ item, active, sedeCode: sede || "PV001", allSedes: todas === true });

  if (!result.ok) {
    return res.status(500).json(result);
  }

  return res.status(200).json(result);
}

/**
 * Adoptar productos existentes de Woo → Supabase
 */
export async function adoptWooProducts(req, res) {
  try {
    const result = await catalogService.adoptWooProducts();
    return res.json(result);
  } catch (err) {
    console.error("adoptWooProducts error:", err);
    return res.status(500).json({
      ok: false,
      message: err.message,
    });
  }
}

/**
 * Herramienta de diagnóstico para items problemáticos
 */
export async function debugItem(req, res) {
  const { sku } = req.params;
  const result = await catalogService.debugSkuStatus(sku);
  return res.json(result);
}

/**
 * Actualizar producto en WooCommerce (Nombre, Imagen, Precio...)
 */
export async function updateProduct(req, res) {
  const { id } = req.params;
  const data = req.body; // { name, image_url, categories: [id, id] }

  try {
    const result = await catalogService.updateProductInWoo(id, data);
    return res.json(result);
  } catch (err) {
    console.error("updateProduct error:", err);
    return res.status(500).json({ ok: false, message: err.message });
  }
}

// --- CATEGORIAS ---
export async function listCategories(req, res) {
  try {
    const result = await wooService.getCategories();
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
}

export async function createCategory(req, res) {
  try {
    const result = await wooService.createCategory(req.body);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
}

// --- TAGS (MARCAS) ---
export async function listTags(req, res) {
  try {
    // Buscar tanto Tags como Brands (Plugin)
    const [tagsRes, brandsRes] = await Promise.all([
      wooService.getTags(),
      wooService.getBrands()
    ]);

    // Combinar resultados
    const allItems = [
      ...(tagsRes.ok ? tagsRes.data : []),
      ...(brandsRes.ok ? brandsRes.data : [])
    ];

    // Deduplicar (solo si nombre coincide exactamente, preferir Brand?)
    // Realmente, si existe una marca "Sony" y un tag "Sony", mostrarlos ambos podría confundir,
    // pero tienen IDs diferentes. Mejor mostrarlos y dejar que el usuario elija.
    // Ordenar por nombre
    allItems.sort((a,b) => a.name.localeCompare(b.name));

    return res.json({ ok: true, data: allItems });
  } catch (err) {
    console.error("❌ Error en listTags:", err.message);
    if(err.response) console.error("Detalle API Woo:", JSON.stringify(err.response.data));
    return res.status(500).json({ ok: false, message: err.message });
  }
}

export async function createTag(req, res) {
  try {
    const result = await wooService.createTag(req.body);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
}

export async function deleteTag(req, res) {
  try {
    const { id } = req.params;
    const result = await wooService.deleteTag(id);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
}

export async function getProductDetail(req, res) {
    try {
        const { id } = req.params;
        const result = await wooService.getProduct(id);
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
}

export async function listVariations(req, res) {
    try {
        const { id } = req.params;
        const result = await wooService.getProductVariations(id);
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
}

export async function updateVariationImage(req, res) {
    try {
        const { id, varId } = req.params;
        const { image } = req.body; // { src: "https://..." }
        if (!image?.src) return res.status(400).json({ ok: false, message: "image.src requerido" });
        const result = await catalogService.updateVariationImageInWoo(id, varId, image);
        return res.json(result);
    } catch (err) {
        console.error("updateVariationImage error:", err);
        return res.status(500).json({ ok: false, message: err.message });
    }
}

export async function syncVariationPrice(req, res) {
    try {
        const { id, varId } = req.params;
        const { price } = req.body;
        if (price === undefined || price === null) return res.status(400).json({ ok: false, message: "price requerido" });
        const result = await catalogService.syncVariationPriceInWoo(id, varId, price);
        return res.json(result);
    } catch (err) {
        console.error("syncVariationPrice error:", err);
        return res.status(500).json({ ok: false, message: err.message });
    }
}

export async function createNewProduct(req, res) {
  try {
    const result = await catalogService.createProductInWoo(req.body);
    return res.json(result);
  } catch (err) {
    console.error("createProduct error:", err.response?.data || err.message);
    // err.userMessage trae el motivo real de WooCommerce (SKU duplicado, imagen, etc.)
    const status = err.response?.status >= 400 && err.response?.status < 500 ? 400 : 500;
    return res.status(status).json({ ok: false, message: err.userMessage || err.message, code: err.response?.data?.code || null });
  }
}

export async function getSedes(req, res) {
  try {
    const result = await catalogService.getSedes();
    return res.json(result);
  } catch (err) {
    console.error("getSedes error:", err);
    return res.status(500).json({ ok: false, message: err.message });
  }
}

/**
 * Comparación LIVE Woo vs Siesa (precio + inventario)
 * REVERTIDO: Usa catalog.service.js (LIVE) en vez de audit.service.js (SNAPSHOT)
 */
export async function liveCompare(req, res) {
  try {
    const { sede, page, limit, item } = req.query;

    const result = await catalogService.getLiveComparison({
        sede: sede || "PV001",
        page: Number(page) || 1,
        limit: Number(limit) || 20,
        item
      });
  
    return res.json(result);

  } catch (err) {
    console.error("liveCompare error:", err);
    return res.status(500).json({
      ok: false,
      message: "Error en comparación en vivo",
      error: err.message
    });
  }
}

export async function priceDiffReport(req, res) {
  try {
    const { sede, page, productFilter } = req.query;
    const result = await catalogService.getPriceDiffReportPage({
      sede: sede || "PV001",
      page: Number(page) || 1,
      limit: 100,
      productFilter: productFilter || 'all'
    });
    return res.json(result);
  } catch (err) {
    console.error("priceDiffReport error:", err);
    return res.status(500).json({
      ok: false,
      message: "Error generando reporte de diferencias",
      error: err.message
    });
  }
}

/**
 * ¿SIESA vende este ítem por kilo? (para preseleccionar "Se vende por: Peso" al crear)
 */
export async function siesaWeightInfo(req, res) {
  try {
    const info = await catalogService.getSiesaWeightInfo({ item: req.params.item, lista: req.query.lista || "P01" });
    return res.json({ ok: true, ...info });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
}

/**
 * Convierte un producto ya creado (por unidad) a pesable Kg / 500g en todas las sedes.
 */
export async function convertToWeight(req, res) {
  try {
    const result = await catalogService.convertProductToWeight(req.params.item);
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    console.error("convertToWeight error:", err.response?.data || err.message);
    return res.status(500).json({ ok: false, message: err.response?.data?.message || err.message });
  }
}
