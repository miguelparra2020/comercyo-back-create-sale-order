import type { Pool } from 'pg';

type Db = Pick<Pool, 'query'>;

// Tarea 56: rutas de entrega. Los pedidos a domicilio "Listo para despachar"
// (empacados, esperando ruta) y "En camino" de la tienda con a dónde
// van, para que el front arme la ruta (de la tienda al más cercano, y así) y
// la abra en Google Maps. Los del marketplace traen el pin que puso el
// cliente; los manuales solo la dirección del cliente (Google la busca).

export type ParadaEntrega = {
  id_sales_order: string;
  numero: string;
  cliente: string;
  telefono: string | null;
  direccion: string | null;
  detalle_direccion: string | null;
  ciudad: string | null;
  ubicacion: { lat: number; lng: number } | null;
  total: number;
  condicion_pago: 'anticipado' | 'contra_entrega' | null;
  fecha_entrega: string | null;
  estado: 'Listo para despachar' | 'En camino';
  /** 2026-12-30: 'extra' = parada que no es un pedido (garantía, documento…). */
  tipo: 'pedido' | 'extra';
  /** Solo en las extra: qué es y la nota. */
  concepto?: string;
  notas?: string | null;
};

export type ParadaExtraInput = {
  concepto: string;
  nombre: string;
  telefono?: string | null;
  direccion: string;
  detalle_direccion?: string | null;
  ubicacion?: { lat: number; lng: number } | null;
  fecha: string;
  notas?: string | null;
};

export type RutasEntrega = {
  origen: { direccion: string | null; ubicacion: { lat: number; lng: number } | null };
  paradas: ParadaEntrega[];
};

// Más que esto en camino a la vez no cabe en una ruta razonable.
export const MAX_PARADAS = 100;

const fecha = (v: unknown): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
const coords = (lat: unknown, lng: unknown) =>
  lat == null || lng == null ? null : { lat: Number(lat), lng: Number(lng) };

/** Hoy en Bogotá (YYYY-MM-DD). */
export const hoyBogota = (now = new Date()) => new Date(now.getTime() - 5 * 3600_000).toISOString().slice(0, 10);

/** Id de una parada extra en la lista de la ruta (no choca con los ids de pedidos). */
export const idExtra = (id: string | number) => `extra-${id}`;

export const getDeliveryRoutes = async (db: Db, idTienda: number): Promise<RutasEntrega> => {
  const [tienda, pedidos, extras] = await Promise.all([
    db.query(`SELECT latitud, longitud, direccion FROM store_info WHERE id_own_project = $1::bigint`, [idTienda]),
    db.query(
      `SELECT so.id_sales_order::text AS id_sales_order, so.numero, so.cliente_nombre,
              coalesce(mo.telefono, c.telefono) AS telefono,
              coalesce(mo.direccion, c.direccion) AS direccion,
              mo.detalle_direccion, ci.city_name AS ciudad,
              coalesce(so.entrega_latitud, mo.latitud) AS latitud,
              coalesce(so.entrega_longitud, mo.longitud) AS longitud, so.total, so.fecha_entrega,
              coalesce(mo.condicion_pago, so.condicion_pago) AS condicion_pago, so.estado::text AS estado
         FROM sales_orders so
         JOIN customers c ON c.id_customer = so.id_customer
         LEFT JOIN marketplace_orders mo ON mo.id_sales_order = so.id_sales_order
         LEFT JOIN dropi_orders dro ON dro.id_sales_order = so.id_sales_order
         LEFT JOIN cities ci ON ci.id_city = mo.id_city
        WHERE so.id_own_project = $1::bigint AND so.estado IN ('Listo para despachar', 'En camino') AND so.deleted_at IS NULL
          AND coalesce(mo.entrega, dro.entrega, 'domicilio') <> 'recoger'
        ORDER BY so.fecha_entrega NULLS LAST, so.id_sales_order
        LIMIT ${MAX_PARADAS}`,
      [idTienda]
    ),
    // Paradas extra pendientes desde su fecha (las de días pasados siguen hasta que se marcan).
    db.query(
      `SELECT id_parada::text AS id, concepto, nombre, telefono, direccion, detalle_direccion, latitud, longitud, fecha, notas
         FROM ruta_paradas_extra
        WHERE id_own_project = $1::bigint AND estado = 'pendiente' AND fecha <= $2::date
        ORDER BY fecha, id_parada
        LIMIT ${MAX_PARADAS}`,
      [idTienda, hoyBogota()]
    ),
  ]);
  const t = tienda.rows[0];
  return {
    origen: { direccion: t?.direccion ?? null, ubicacion: coords(t?.latitud, t?.longitud) },
    paradas: pedidos.rows.map((r) => ({
      id_sales_order: r.id_sales_order,
      numero: r.numero,
      cliente: r.cliente_nombre,
      telefono: r.telefono ?? null,
      direccion: r.direccion ?? null,
      detalle_direccion: r.detalle_direccion ?? null,
      ciudad: r.ciudad ?? null,
      ubicacion: coords(r.latitud, r.longitud),
      total: Number(r.total),
      condicion_pago: r.condicion_pago ?? null,
      fecha_entrega: fecha(r.fecha_entrega),
      estado: r.estado === 'En camino' ? 'En camino' : 'Listo para despachar',
      tipo: 'pedido' as const,
    })).concat(
      extras.rows.map((r) => ({
        id_sales_order: idExtra(r.id),
        numero: r.concepto,
        cliente: r.nombre,
        telefono: r.telefono ?? null,
        direccion: r.direccion ?? null,
        detalle_direccion: r.detalle_direccion ?? null,
        ciudad: null,
        ubicacion: coords(r.latitud, r.longitud),
        total: 0,
        condicion_pago: null,
        fecha_entrega: fecha(r.fecha),
        // Va en la ruta como algo por entregar; "Salir a ruta" no la toca.
        estado: 'En camino' as const,
        tipo: 'extra' as const,
        concepto: r.concepto,
        notas: r.notas ?? null,
      }))
    ),
  };
};

// ---------------------------------------------------------------- paradas extra (2026-12-30)

export const crearParadaExtra = async (db: Db, scope: { id_own_project: number; id_user: number }, p: ParadaExtraInput) => {
  const { rows } = await db.query(
    `INSERT INTO ruta_paradas_extra (id_own_project, concepto, nombre, telefono, direccion, detalle_direccion, latitud, longitud, fecha, notas,
                                     created_by_user_id, updated_by_user_id)
     VALUES ($1::bigint, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $11)
     RETURNING id_parada::text AS id`,
    [
      scope.id_own_project, p.concepto.trim(), p.nombre.trim(), p.telefono?.trim() || null, p.direccion.trim(),
      p.detalle_direccion?.trim() || null, p.ubicacion?.lat ?? null, p.ubicacion?.lng ?? null, p.fecha, p.notas?.trim() || null, scope.id_user,
    ]
  );
  return { id: idExtra(rows[0].id) };
};

/** Marca hecha o quita (cancelada) una parada extra pendiente. Devuelve si la encontró. */
export const cerrarParadaExtra = async (db: Db, scope: { id_own_project: number; id_user: number }, id: string, estado: 'hecha' | 'cancelada') => {
  const { rowCount } = await db.query(
    `UPDATE ruta_paradas_extra SET estado = $3, hecha_en = CASE WHEN $3 = 'hecha' THEN now() END, updated_by_user_id = $2, updated_at = now()
      WHERE id_own_project = $1::bigint AND id_parada = $4::bigint AND estado = 'pendiente'`,
    [scope.id_own_project, scope.id_user, estado, id]
  );
  return (rowCount ?? 0) > 0;
};

export const ubicarParadaExtra = async (db: Db, scope: { id_own_project: number; id_user: number }, id: string, ubicacion: { lat: number; lng: number } | null) => {
  const { rowCount } = await db.query(
    `UPDATE ruta_paradas_extra SET latitud = $3, longitud = $4, updated_by_user_id = $2, updated_at = now()
      WHERE id_own_project = $1::bigint AND id_parada = $5::bigint AND estado = 'pendiente'`,
    [scope.id_own_project, scope.id_user, ubicacion?.lat ?? null, ubicacion?.lng ?? null, id]
  );
  return (rowCount ?? 0) > 0;
};

// Ubicar la entrega en el mapa (2026-12-04): la tienda pone (o quita, con
// null) el pin del pedido antes de salir. Solo pedidos de la tienda que
// están Listo para despachar o En camino. Devuelve si lo encontró.
export const ubicarEntrega = async (
  db: Db,
  scope: { id_own_project: number; id_user: number },
  idPedido: string,
  ubicacion: { lat: number; lng: number } | null
): Promise<boolean> => {
  const { rowCount } = await db.query(
    `UPDATE sales_orders SET entrega_latitud = $3, entrega_longitud = $4, updated_by_user_id = $2
      WHERE id_own_project = $1::bigint AND id_sales_order = $5::bigint
        AND estado IN ('Listo para despachar', 'En camino') AND deleted_at IS NULL`,
    [scope.id_own_project, scope.id_user, ubicacion?.lat ?? null, ubicacion?.lng ?? null, idPedido]
  );
  return (rowCount ?? 0) > 0;
};

// Salir a ruta: los escogidos que siguen Listo para despachar pasan a En camino
// (el trigger de estados y los avisos al cliente corren por cada uno).
export const despacharRuta = async (db: Db, scope: { id_own_project: number; id_user: number }, ids: string[]): Promise<string[]> => {
  const { rows } = await db.query(
    `UPDATE sales_orders SET estado = 'En camino', updated_by_user_id = $2
      WHERE id_own_project = $1::bigint AND id_sales_order = ANY($3::bigint[])
        AND estado = 'Listo para despachar' AND deleted_at IS NULL
      RETURNING id_sales_order::text AS id`,
    [scope.id_own_project, scope.id_user, ids]
  );
  return rows.map((r) => r.id);
};
