import { createClient } from '@supabase/supabase-js'

// Normalización de la URL de Supabase para evitar sufijos '/rest/v1' que invalidan el SDK
const rawUrl = import.meta.env.VITE_SUPABASE_URL || 'https://tu-proyecto.supabase.co'
const cleanUrl = rawUrl.replace(/\/rest\/v1\/?$/, '').trim()
const supabaseKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || 'tu_anon_key_publica').trim()

export const isSupabaseConfigured =
  !cleanUrl.includes('tu-proyecto') &&
  !supabaseKey.includes('tu_anon') &&
  supabaseKey.length > 20

export const supabase = createClient(cleanUrl, supabaseKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true
  },
  realtime: {
    params: {
      eventsPerSecond: 10
    }
  }
})

// Catálogo base predeterminado alineado con los datos reales en PostgreSQL
export const DEFAULT_PRODUCTS = [
  {
    id: 1,
    name: 'Arroz 1 kg',
    barcode: '100001',
    rfid_uid: '100001',
    price: 8.5,
    expected_weight_g: 1000.0,
    stock: 30,
    active: true,
    description: 'Arroz de grano largo 1 kg',
    image_url: '🌾'
  },
  {
    id: 2,
    name: 'Azucar 1 kg',
    barcode: '100002',
    rfid_uid: '100002',
    price: 7.0,
    expected_weight_g: 1000.0,
    stock: 25,
    active: true,
    description: 'Azúcar blanca refinada 1 kg',
    image_url: '🍬'
  },
  {
    id: 3,
    name: 'Fideos 400 g',
    barcode: '100003',
    rfid_uid: '100003',
    price: 5.5,
    expected_weight_g: 400.0,
    stock: 40,
    active: true,
    description: 'Fideos en paquete de 400 g',
    image_url: '🍝'
  }
]

// -------------------------------------------------------------
// SERVICIOS DE PRODUCTOS (INVENTARIO CRUD)
// -------------------------------------------------------------
export async function getProductsFromDB() {
  try {
    const { data, error } = await supabase
      .from('products')
      .select('*')
      .order('id', { ascending: true })

    if (error || !data || data.length === 0) {
      const local = localStorage.getItem('local_products')
      if (local) {
        try { return JSON.parse(local) } catch {}
      }
      return DEFAULT_PRODUCTS
    }

    const normalized = data.map((p, idx) => ({
      ...p,
      rfid_uid: p.rfid_uid || p.barcode || `TAG_${p.id}`,
      stock: typeof p.stock === 'number' ? p.stock : (DEFAULT_PRODUCTS[idx]?.stock ?? 20),
      image_url:
        p.image_url ||
        DEFAULT_PRODUCTS.find((dp) => dp.barcode === p.barcode)?.image_url ||
        '📦'
    }))
    localStorage.setItem('local_products', JSON.stringify(normalized))
    return normalized
  } catch (err) {
    console.warn('Error fetching products from Supabase, using fallback:', err)
    const local = localStorage.getItem('local_products')
    return local ? JSON.parse(local) : DEFAULT_PRODUCTS
  }
}

export function normalizeRfidUid(uid) {
  return String(uid || '').trim().toUpperCase()
}

export async function findDuplicateRfidProduct(rfidUid, excludeProductId = null, localProducts = []) {
  const target = normalizeRfidUid(rfidUid)
  if (!target) return null

  const matchLocal = (localProducts || []).find((p) => {
    if (excludeProductId != null && String(p.id) === String(excludeProductId)) return false
    const pRfid = normalizeRfidUid(p.rfid_uid)
    const pBarcode = normalizeRfidUid(p.barcode)
    return (pRfid && pRfid === target) || (pBarcode && pBarcode === target)
  })
  if (matchLocal) return matchLocal

  try {
    const { data, error } = await supabase.from('products').select('*')
    if (!error && Array.isArray(data)) {
      const matchRemote = data.find((p) => {
        if (excludeProductId != null && String(p.id) === String(excludeProductId)) return false
        const pRfid = normalizeRfidUid(p.rfid_uid)
        const pBarcode = normalizeRfidUid(p.barcode)
        return (pRfid && pRfid === target) || (pBarcode && pBarcode === target)
      })
      if (matchRemote) return matchRemote
    }
  } catch {}

  return null
}

export async function saveProductToDB(product) {
  const normalizedRfid = String(product.rfid_uid || '').trim()
  const normalizedBarcode = String(product.barcode || '').trim() || normalizedRfid
  let savedProduct = {
    ...product,
    barcode: normalizedBarcode,
    rfid_uid: normalizedRfid || normalizedBarcode,
    price: parseFloat(product.price),
    expected_weight_g: parseFloat(product.expected_weight_g || 0),
    active: product.active ?? true,
    description: product.description || '',
    image_url: product.image_url || '📦'
  }

  try {
    // Mapeo completo de campos de la tabla `products`
    const fullPayload = {
      name: savedProduct.name,
      barcode: savedProduct.barcode,
      rfid_uid: savedProduct.rfid_uid,
      image_url: savedProduct.image_url,
      price: savedProduct.price,
      expected_weight_g: savedProduct.expected_weight_g,
      active: savedProduct.active,
      description: savedProduct.description
    }

    // Fallback mínimo si la tabla remota no tiene columnas rfid_uid / image_url
    const corePayload = {
      name: savedProduct.name,
      barcode: savedProduct.rfid_uid || savedProduct.barcode,
      price: savedProduct.price,
      expected_weight_g: savedProduct.expected_weight_g,
      active: savedProduct.active,
      description: savedProduct.description
    }

    const executeWrite = async (payloadToUse) => {
      if (product.id && typeof product.id === 'number') {
        return supabase
          .from('products')
          .update(payloadToUse)
          .eq('id', product.id)
          .select()
          .maybeSingle()
      }
      return supabase
        .from('products')
        .insert([payloadToUse])
        .select()
        .maybeSingle()
    }

    let { data, error } = await executeWrite(fullPayload)

    if (error && (error.code === 'PGRST204' || /column .* does not exist/i.test(error.message || ''))) {
      console.warn('Reintentando guardado de producto con columnas base:', error.message)
      const retry = await executeWrite(corePayload)
      data = retry.data
      error = retry.error
    }

    if (!error && data) {
      savedProduct = {
        ...savedProduct,
        ...data,
        rfid_uid: data.rfid_uid || savedProduct.rfid_uid,
        image_url: data.image_url || savedProduct.image_url
      }
    } else if (error) {
      console.warn('Error al guardar producto en Supabase:', error.message)
      if (!savedProduct.id) savedProduct.id = Date.now()
    }
  } catch (err) {
    console.warn('Error guardando en Supabase, guardando localmente:', err)
    if (!savedProduct.id) savedProduct.id = Date.now()
  }

  // Actualizar copia local con stock virtual
  try {
    const local = JSON.parse(localStorage.getItem('local_products') || '[]')
    const idx = local.findIndex(p => p.id === savedProduct.id)
    if (idx >= 0) {
      local[idx] = { ...local[idx], ...savedProduct }
    } else {
      local.push(savedProduct)
    }
    localStorage.setItem('local_products', JSON.stringify(local))
  } catch {}

  return savedProduct
}

export async function deleteProductFromDB(id) {
  try {
    await supabase.from('products').delete().eq('id', id)
  } catch (err) {
    console.warn('Error eliminando de Supabase:', err)
  }

  try {
    const local = JSON.parse(localStorage.getItem('local_products') || '[]')
    const filtered = local.filter(p => p.id !== id)
    localStorage.setItem('local_products', JSON.stringify(filtered))
  } catch {}
}

// -------------------------------------------------------------
// SERVICIOS DE COMPRAS Y SALIDA DE MERCADERÍA
// -------------------------------------------------------------
export async function getPurchasesFromDB(limit = 100) {
  try {
    const { data: purchases, error } = await supabase
      .from('purchases')
      .select('*, purchase_items(*)')
      .order('started_at', { ascending: false })
      .limit(limit)

    if (error || !purchases || purchases.length === 0) {
      const local = localStorage.getItem('local_purchases')
      return local ? JSON.parse(local) : []
    }
    return purchases
  } catch (err) {
    console.warn('Error fetching purchases:', err)
    const local = localStorage.getItem('local_purchases')
    return local ? JSON.parse(local) : []
  }
}

export async function recordCompletedPurchase({ items, total, paymentMethod, measuredWeightG, customerId }) {
  // `status` debe respetar el CHECK de PostgreSQL ('pagada')
  const purchasePayload = {
    total: parseFloat(total),
    status: 'pagada',
    customer_id: customerId || null,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString()
  }

  let purchaseId = Date.now()

  try {
    const { data: createdPurchase, error: pError } = await supabase
      .from('purchases')
      .insert([purchasePayload])
      .select()
      .maybeSingle() // <-- .maybeSingle() evita excepciones de 0 filas

    if (!pError && createdPurchase) {
      purchaseId = createdPurchase.id

      // `product_name` es una columna NOT NULL en `purchase_items`
      const itemsPayload = items.map(item => ({
        purchase_id: purchaseId,
        product_id: typeof item.id === 'number' ? item.id : null,
        product_name: item.name || 'Producto General',
        quantity: item.quantity,
        unit_price: parseFloat(item.price),
        subtotal: parseFloat((item.price * item.quantity).toFixed(2)),
        measured_weight_g: parseFloat(
          item.measured_weight_g != null
            ? item.measured_weight_g
            : (item.expected_weight_g || 0) * item.quantity
        )
      }))

      await supabase.from('purchase_items').insert(itemsPayload)
    } else if (pError) {
      console.warn('Error insertando compra en Supabase:', pError.message)
    }
  } catch (err) {
    console.warn('Error al registrar compra en Supabase, procesando local:', err)
  }

  // Actualización de inventario local
  try {
    const local = JSON.parse(localStorage.getItem('local_products') || JSON.stringify(DEFAULT_PRODUCTS))
    const updated = local.map(prod => {
      const itemSold = items.find(i => i.id === prod.id)
      if (itemSold) {
        const newStock = Math.max(0, (prod.stock ?? 20) - itemSold.quantity)
        return { ...prod, stock: newStock }
      }
      return prod
    })
    localStorage.setItem('local_products', JSON.stringify(updated))
  } catch {}

  // Guardar historial local
  const localPurchase = {
    id: purchaseId,
    total: parseFloat(total),
    status: 'pagada',
    payment_method: paymentMethod || 'TARJETA',
    measured_weight_g: measuredWeightG || 0,
    started_at: new Date().toISOString(),
    purchase_items: items.map(i => ({
      id: Date.now() + Math.random(),
      purchase_id: purchaseId,
      product_id: i.id,
      product_name: i.name,
      quantity: i.quantity,
      unit_price: i.price,
      subtotal: (i.price * i.quantity).toFixed(2),
      measured_weight_g:
        i.measured_weight_g != null
          ? parseFloat(i.measured_weight_g)
          : (i.expected_weight_g || 0) * i.quantity
    }))
  }

  try {
    const history = JSON.parse(localStorage.getItem('local_purchases') || '[]')
    history.unshift(localPurchase)
    localStorage.setItem('local_purchases', JSON.stringify(history.slice(0, 50)))
  } catch {}

  return localPurchase
}

// -------------------------------------------------------------
// SERVICIOS DE TELEMETRÍA IOT (SENSOR_READINGS)
// -------------------------------------------------------------
export async function getSensorReadingsFromDB(limit = 20) {
  try {
    const { data, error } = await supabase
      .from('sensor_readings')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit)

    if (error || !data || data.length === 0) {
      const local = localStorage.getItem('local_readings')
      return local ? JSON.parse(local) : []
    }
    return data
  } catch (err) {
    console.warn('Error fetching sensor readings:', err)
    const local = localStorage.getItem('local_readings')
    return local ? JSON.parse(local) : []
  }
}

export async function getLatestSensorReadingsMap(types = ['rc522', 'hx711', 'magnetico', 'proximidad']) {
  const latestMap = {}
  await Promise.all(
    types.map(async (sensorType) => {
      try {
        const { data, error } = await supabase
          .from('sensor_readings')
          .select('*')
          .eq('sensor_type', sensorType)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()

        if (!error && data) {
          latestMap[sensorType] = data
        }
      } catch {}
    })
  )
  return latestMap
}

export async function getSensorReadingsSince(sinceIso, limit = 30) {
  try {
    let query = supabase
      .from('sensor_readings')
      .select('*')
      .order('created_at', { ascending: true })
      .limit(limit)

    if (sinceIso) {
      query = query.gt('created_at', sinceIso)
    }

    const { data, error } = await query
    if (!error && Array.isArray(data)) return data
  } catch {}
  return []
}

export async function insertSensorReading({ sensor_type, numeric_value, rfid_uid, device_id = 1, metadata = {} }) {
  // `sensor_type` debe cumplir con la restricción CHECK de PostgreSQL
  const validSensorType = ['magnetico', 'proximidad', 'hx711', 'rc522', 'vision_ia'].includes(sensor_type)
    ? sensor_type
    : 'rc522'

  const reading = {
    sensor_type: validSensorType,
    numeric_value: typeof numeric_value === 'number' ? numeric_value : parseFloat(numeric_value || 0),
    rfid_uid: rfid_uid || null,
    device_id: typeof device_id === 'number' ? device_id : 1, // Exige tipo BIGINT
    metadata
  }

  try {
    const { data, error } = await supabase
      .from('sensor_readings')
      .insert([reading])
      .select()
      .maybeSingle() // <-- .maybeSingle() previene el error PGRST116 / 406

    if (!error && data) return data
  } catch (err) {
    console.warn('Error inserting reading to Supabase:', err)
  }

  // Backup local
  try {
    const local = JSON.parse(localStorage.getItem('local_readings') || '[]')
    reading.id = Date.now()
    reading.created_at = new Date().toISOString()
    local.unshift(reading)
    localStorage.setItem('local_readings', JSON.stringify(local.slice(0, 50)))
  } catch {}

  return reading
}


// -------------------------------------------------------------
// SERVICIOS DE AUTENTICACIÓN Y PERFILES DE USUARIO
// -------------------------------------------------------------
export async function getUserProfileRole(userId) {
  if (!userId) return null
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', userId)
      .maybeSingle()

    if (error) {
      console.warn('Error al consultar perfil en Supabase:', error.message)
      return null
    }

    if (!data?.role) {
      console.warn('No se encontró el rol para el usuario:', userId)
      return null
    }

    return data.role
  } catch (err) {
    console.warn('Excepción al consultar perfil en Supabase:', err)
    return null
  }
}
