import type { Pool, PoolClient } from 'pg';
import { escapeLike } from '../lib/like';
import { orderNotFound, SalesOrderError } from '../lib/pv-errors';
import { withTransaction } from '../lib/transaction';
import { findInvoiceId } from './sales-invoice-payments.service';
import {
  AJUSTES_COLUMNS,
  type Estado,
  type InvoiceBody,
  type UpdateInvoiceBody,
  type ListQuery,
  type OrderBody,
  type OrderLineInput,
  type TipoAjuste,
  type UpdateOrderBody,
  PLAZO_CREDITO_DEFECTO,
} from '../validation/sales-orders.validation';

type Db = Pick<Pool, 'query' | 'connect'>;
type Queryable = Pick<Pool | PoolClient, 'query'>;

export type Scope = {
  id_own_project: number;
  id_user: number;
};

// Target state of each action route (POST /sales-orders/:id/<action>).
export const TRANSICIONES = {
  prepare: 'En preparación',
  ready: 'Listo para despachar',
  ship: 'En camino',
  deliver: 'Entregado',
  cancel: 'Cancelado',
} as const satisfies Record<string, Estado>;

export type Transicion = keyof typeof TRANSICIONES;

export type SalesOrderLineDto = {
  id_sales_order_line: string;
  // Tarea 12: una línea es de un producto o de un servicio (cobro de citas).
  id_product: string | null;
  id_service: string | null;
  producto_nombre: string;
  referencia: string;
  cantidad: number;
  precio_unitario: string;
  subtotal: string;
  // Product cost when the line was added (DB snapshot of productos.precio_costo).
  costo_unitario: string;
  // Foto principal del producto; null si no tiene o es un servicio.
  foto_url: string | null;
};

// Estado de cobro de la factura: lo calcula v_sales_invoices con la fecha de
// Bogotá (Anulada no aparece aquí: solo se lee la factura vigente).
export type EstadoFactura = 'Pendiente' | 'Vencida' | 'Pagada';

// Factura de venta vigente del pedido (a lo sumo una: sales_invoices_pedido_uniq).
// Misma forma que la factura de compra en comercyo-back-create-purchase-order:
// pagado = suma de los abonos vigentes (sales_invoices.abonado, lo mantiene la BD).
export type SalesInvoiceDto = {
  id_sales_invoice: string;
  numero: string;
  fecha_emision: string;
  fecha_vencimiento: string;
  total: string;
  notas: string;
  created_at: string;
  pagado: string;
  // Dinero devuelto al cliente por devoluciones: baja el saldo (nota crédito).
  reintegrado: string;
  // Gastos de la factura (comisiones, envío...): bajan la ganancia del pedido.
  gastos: string;
  saldo: string;
  estado: EstadoFactura;
  dias_vencida: number | null;
};

export const ORIGENES_PEDIDO = ['Manual', 'Marketplace'] as const;
export type OrigenPedido = (typeof ORIGENES_PEDIDO)[number];

// Un pedido es del marketplace si el checkout del carrito (comercyo-back-cart)
// le dejó su fila en marketplace_orders; si no, se creó a mano. Las lecturas
// hacen LEFT JOIN marketplace_orders mo (ORIGEN_JOINED); el WHERE de la lista y
// el RETURNING del borrado, que no tienen el join, usan ORIGEN_EXPRESSION.
const ORIGEN_EXPRESSION = `CASE WHEN EXISTS (SELECT 1 FROM marketplace_orders mo WHERE mo.id_sales_order = so.id_sales_order)
  THEN 'Marketplace' ELSE 'Manual' END`;
const ORIGEN_JOINED = `CASE WHEN mo.id_sales_order IS NULL THEN 'Manual' ELSE 'Marketplace' END`;

export type SalesOrderDto = {
  id_sales_order: string;
  id_own_project: number;
  numero: string;
  id_customer: string;
  cliente_nombre: string;
  fecha: string;
  fecha_entrega: string;
  notas: string;
  estado: Estado;
  // Adjustments sent by the API.
  descuento_tipo: TipoAjuste | null;
  descuento_valor: string;
  impuesto_tipo: TipoAjuste | null;
  impuesto_valor: string;
  costo_envio: string;
  // Computed by the DB (sales_orders_sync_total), read-only.
  subtotal: string;
  descuento_monto: string;
  impuesto_monto: string;
  total: string;
  atrasado: boolean;
  // Dónde se tomó: a mano en Pedidos de venta o por el cliente en el marketplace.
  origen: OrigenPedido;
  // Condición de pago que eligió el cliente en el marketplace (null en los manuales y en los de antes).
  condicion_pago: 'anticipado' | 'contra_entrega' | null;
  // Contado o crédito (Cartera solo ve los de crédito) y días de plazo del crédito.
  forma_pago: 'contado' | 'credito';
  plazo_dias: number | null;
  // Pedidos del marketplace: domicilio o recoger en la tienda (null en los manuales).
  entrega: 'domicilio' | 'recoger' | null;
  // Kilómetros cobrados en el domicilio del marketplace (null si no hubo kilometraje).
  km_cobrados: number | null;
  // Franja de entrega que escogió el cliente del marketplace (el día va en fecha_entrega).
  franja_entrega: 'manana' | 'tarde' | null;
  // Medio con el que el cliente del marketplace dijo que paga (Nequi, efectivo...);
  // null en los manuales o si la tienda no tiene medios de pago configurados.
  medio_pago: { tipo: string; nombre: string } | null;
  // Tienda del dropshipper por la que entró el pedido (dropi_orders), o null si
  // lo compraron directo en la tienda o se tomó a mano.
  dropshipper: { id: string; nombre_tienda: string; slug: string | null } | null;
  entregado_en: string | null;
  created_at: string;
  updated_at: string | null;
  factura: SalesInvoiceDto | null;
  lineas: SalesOrderLineDto[];
};

// --------------------------------------------------------------------------
// SQL
// --------------------------------------------------------------------------

// Dates go out through to_char so they are plain 'YYYY-MM-DD' strings: pg
// would otherwise parse a `date` into a JS Date at local midnight, which
// shifts a day when serialized to UTC. bigint/numeric are cast to text so
// they never lose precision.
const orderColumns = (atrasado: string, origen: string) => `
  so.id_sales_order::text AS id_sales_order,
  so.id_own_project::text AS id_own_project,
  so.numero,
  so.id_customer::text AS id_customer,
  so.cliente_nombre,
  to_char(so.fecha, 'YYYY-MM-DD') AS fecha,
  to_char(so.fecha_entrega, 'YYYY-MM-DD') AS fecha_entrega,
  so.notas,
  so.estado::text AS estado,
  so.descuento_tipo,
  so.descuento_valor::text AS descuento_valor,
  so.impuesto_tipo,
  so.impuesto_valor::text AS impuesto_valor,
  so.costo_envio::text AS costo_envio,
  so.subtotal::text AS subtotal,
  so.descuento_monto::text AS descuento_monto,
  so.impuesto_monto::text AS impuesto_monto,
  so.total::text AS total,
  ${atrasado} AS atrasado,
  ${origen} AS origen,
  so.entregado_en,
  so.created_at,
  so.updated_at
`;

// Same definition as v_sales_orders.atrasado, for reads off the base table.
const ATRASADO_EXPRESSION = `(so.estado IN ('Pendiente', 'En preparación', 'Listo para despachar', 'En camino') AND so.fecha_entrega < current_date)`;

// Factura vigente (no anulada) del pedido, desde v_sales_invoices: saldo,
// estado (Pendiente / Vencida / Pagada) y dias_vencida ya vienen calculados
// con fecha_bogota(). Sin factura -> todas las columnas factura_* en null.
const FACTURA_COLUMNS = `
  vi.id_sales_invoice::text AS factura_id,
  vi.numero AS factura_numero,
  to_char(vi.fecha_emision, 'YYYY-MM-DD') AS factura_fecha_emision,
  to_char(vi.fecha_vencimiento, 'YYYY-MM-DD') AS factura_fecha_vencimiento,
  vi.total::text AS factura_total,
  vi.notas AS factura_notas,
  vi.created_at AS factura_created_at,
  vi.abonado::text AS factura_pagado,
  dev.reintegrado::text AS factura_reintegrado,
  gas.gastos::text AS factura_gastos,
  greatest(vi.total - vi.abonado - dev.reintegrado, 0)::text AS factura_saldo,
  CASE WHEN vi.abonado + dev.reintegrado >= vi.total THEN 'Pagada' ELSE vi.estado END AS factura_estado,
  CASE WHEN vi.abonado + dev.reintegrado >= vi.total THEN NULL ELSE vi.dias_vencida END AS factura_dias_vencida
`;

// Condición de pago: la del cliente en el marketplace o, en los manuales, la
// que puso la tienda (sales_orders.condicion_pago, tarea 8; la vista no la trae).
const SELECT_ORDER_FROM_VIEW = `SELECT ${orderColumns('so.atrasado', ORIGEN_JOINED)},
  -- Lo que la tienda corrigió en el pedido (sx) manda sobre lo que eligió el cliente (mo).
  coalesce(sx.condicion_pago, mo.condicion_pago) AS condicion_pago,
  sx.forma_pago, sx.plazo_dias,
  -- Marketplace: domicilio o recoger; Dropi del panel también (dro.entrega, 2026-11-22); manuales: null.
  CASE WHEN mo.id_sales_order IS NOT NULL THEN coalesce(mo.entrega, 'domicilio') ELSE dro.entrega END AS entrega, mo.km_cobrados, coalesce(mo.franja_entrega, dro.franja_entrega) AS franja_entrega,
  CASE WHEN sx.medio_pago_nombre IS NOT NULL THEN sx.medio_pago_tipo
       WHEN mo.medio_pago_nombre IS NOT NULL THEN mo.medio_pago_tipo
       ELSE dro.medio_pago_tipo END AS medio_pago_tipo,
  coalesce(sx.medio_pago_nombre, mo.medio_pago_nombre, dro.medio_pago_nombre) AS medio_pago_nombre,
  dsh.id_dropshipper::text AS dropshipper_id, dsh.nombre_tienda AS dropshipper_tienda, dsh.slug AS dropshipper_slug, ${FACTURA_COLUMNS}
  FROM v_sales_orders so
  LEFT JOIN marketplace_orders mo ON mo.id_sales_order = so.id_sales_order
  LEFT JOIN dropi_orders dro ON dro.id_sales_order = so.id_sales_order
  LEFT JOIN dropshippers dsh ON dsh.id_dropshipper = dro.id_dropshipper
  LEFT JOIN sales_orders sx ON sx.id_sales_order = so.id_sales_order
  LEFT JOIN v_sales_invoices vi ON vi.id_sales_order = so.id_sales_order AND vi.anulada_en IS NULL
  LEFT JOIN LATERAL (
    -- Reintegros de devoluciones: con ellos la factura puede quedar pagada sin abonos completos.
    SELECT coalesce(sum(d.monto_reintegro) FILTER (WHERE d.resolucion = 'Reintegro'), 0) AS reintegrado
      FROM sales_returns d WHERE d.id_sales_invoice = vi.id_sales_invoice
  ) dev ON vi.id_sales_invoice IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT coalesce(sum(g.valor), 0) AS gastos
      FROM sales_invoice_expenses g WHERE g.id_sales_invoice = vi.id_sales_invoice
  ) gas ON vi.id_sales_invoice IS NOT NULL`;

const LINE_COLUMNS = `
  id_sales_order::text AS id_sales_order,
  id_sales_order_line::text AS id_sales_order_line,
  id_product::text AS id_product,
  -- to_jsonb: funciona antes y después de la migración que agrega id_service.
  (to_jsonb(sales_order_lines) ->> 'id_service') AS id_service,
  producto_nombre,
  referencia,
  cantidad,
  precio_unitario::text AS precio_unitario,
  subtotal::text AS subtotal,
  costo_unitario::text AS costo_unitario,
  -- Foto principal del producto (función de la BD, migración 20261213080000_foto_producto).
  foto_producto(id_product) AS foto_url
`;

// numero is 'PED-' + a zero-padded counter that grows past 4 digits
// ('PED-10000' > 'PED-9999'), so order by length first to sort numerically.
const LIST_ORDER_BY = `ORDER BY so.fecha DESC, length(so.numero) DESC, so.numero DESC`;

// --------------------------------------------------------------------------
// Serialization
// --------------------------------------------------------------------------

const toIso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
};

// Normally already a 'YYYY-MM-DD' string (see orderColumns). If a Date ever
// shows up, pg built it at local midnight, so read it back with local getters.
export const toDateOnly = (value: unknown): string => {
  if (value instanceof Date) {
    const y = String(value.getFullYear()).padStart(4, '0');
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(value);
};

export const toLineDto = (row: any): SalesOrderLineDto => ({
  id_sales_order_line: String(row.id_sales_order_line),
  id_product: row.id_product == null ? null : String(row.id_product),
  id_service: row.id_service == null ? null : String(row.id_service),
  producto_nombre: row.producto_nombre,
  referencia: row.referencia,
  cantidad: Number(row.cantidad),
  precio_unitario: String(row.precio_unitario),
  subtotal: String(row.subtotal),
  costo_unitario: String(row.costo_unitario),
  foto_url: row.foto_url ?? null,
});

// factura_* come from the LEFT JOIN in SELECT_ORDER_FROM_VIEW; absent or null -> no invoice.
export const toInvoiceDto = (row: any): SalesInvoiceDto | null =>
  row.factura_id
    ? {
        id_sales_invoice: String(row.factura_id),
        numero: row.factura_numero,
        fecha_emision: toDateOnly(row.factura_fecha_emision),
        fecha_vencimiento: toDateOnly(row.factura_fecha_vencimiento),
        total: String(row.factura_total),
        notas: row.factura_notas ?? '',
        created_at: toIso(row.factura_created_at) as string,
        pagado: String(row.factura_pagado ?? '0'),
        reintegrado: String(row.factura_reintegrado ?? '0'),
        gastos: String(row.factura_gastos ?? '0'),
        saldo: String(row.factura_saldo ?? row.factura_total),
        estado: row.factura_estado,
        dias_vencida: row.factura_dias_vencida === null || row.factura_dias_vencida === undefined ? null : Number(row.factura_dias_vencida),
      }
    : null;

// id_own_project is a number (as in purchase orders); id_customer is a
// string (as comercyo-back-create-customers returns it).
export const toOrderDto = (row: any, lineas: SalesOrderLineDto[]): SalesOrderDto => ({
  id_sales_order: String(row.id_sales_order),
  id_own_project: Number(row.id_own_project),
  numero: row.numero,
  id_customer: String(row.id_customer),
  cliente_nombre: row.cliente_nombre,
  fecha: toDateOnly(row.fecha),
  fecha_entrega: toDateOnly(row.fecha_entrega),
  notas: row.notas,
  estado: row.estado,
  descuento_tipo: row.descuento_tipo ?? null,
  descuento_valor: String(row.descuento_valor),
  impuesto_tipo: row.impuesto_tipo ?? null,
  impuesto_valor: String(row.impuesto_valor),
  costo_envio: String(row.costo_envio),
  subtotal: String(row.subtotal),
  descuento_monto: String(row.descuento_monto),
  impuesto_monto: String(row.impuesto_monto),
  total: String(row.total),
  atrasado: row.atrasado === true,
  origen: row.origen === 'Marketplace' ? 'Marketplace' : 'Manual',
  condicion_pago: row.condicion_pago === 'anticipado' || row.condicion_pago === 'contra_entrega' ? row.condicion_pago : null,
  forma_pago: row.forma_pago === 'credito' ? 'credito' : 'contado',
  plazo_dias: row.forma_pago === 'credito' && row.plazo_dias != null ? Number(row.plazo_dias) : null,
  entrega: row.entrega === 'recoger' ? 'recoger' : row.entrega === 'domicilio' ? 'domicilio' : null,
  km_cobrados: row.km_cobrados === null || row.km_cobrados === undefined ? null : Number(row.km_cobrados),
  franja_entrega: row.franja_entrega === 'manana' || row.franja_entrega === 'tarde' ? row.franja_entrega : null,
  medio_pago: row.medio_pago_nombre ? { tipo: String(row.medio_pago_tipo ?? ''), nombre: String(row.medio_pago_nombre) } : null,
  dropshipper: row.dropshipper_id
    ? { id: String(row.dropshipper_id), nombre_tienda: row.dropshipper_tienda ?? '', slug: row.dropshipper_slug ?? null }
    : null,
  entregado_en: toIso(row.entregado_en),
  created_at: toIso(row.created_at),
  updated_at: toIso(row.updated_at),
  factura: toInvoiceDto(row),
  lineas,
});

// --------------------------------------------------------------------------
// Reads
// --------------------------------------------------------------------------

// The lines of every order on the page come from ONE query and are grouped in
// memory - never one query per order. Lines are inserted in request order
// (WITH ORDINALITY), so the identity id keeps that order.
const fetchLines = async (db: Queryable, orderIds: string[]) => {
  const byOrder = new Map<string, SalesOrderLineDto[]>(orderIds.map((id) => [id, []]));
  if (!orderIds.length) return byOrder;

  const { rows } = await db.query(
    `SELECT ${LINE_COLUMNS} FROM sales_order_lines
     WHERE id_sales_order = ANY($1::bigint[])
     ORDER BY id_sales_order_line ASC`,
    [orderIds]
  );
  for (const row of rows) {
    byOrder.get(String(row.id_sales_order))?.push(toLineDto(row));
  }
  return byOrder;
};

const withLines = async (db: Queryable, rows: any[]) => {
  const lines = await fetchLines(db, rows.map((row) => String(row.id_sales_order)));
  return rows.map((row) => toOrderDto(row, lines.get(String(row.id_sales_order)) ?? []));
};

const findOrder = async (db: Queryable, id: string, id_own_project: number) => {
  const { rows } = await db.query(
    `${SELECT_ORDER_FROM_VIEW} WHERE so.id_sales_order = $1 AND so.id_own_project = $2`,
    [id, id_own_project]
  );
  if (!rows[0]) return null;
  const [order] = await withLines(db, rows);
  return order;
};

export const getSalesOrder = async (db: Db, id: string, id_own_project: number) => {
  const order = await findOrder(db, id, id_own_project);
  if (!order) throw orderNotFound();
  return order;
};

export const listSalesOrders = async (db: Db, id_own_project: number, query: ListQuery) => {
  const { search, estado, id_customer, atrasado, origen, fecha_desde, fecha_hasta, page, limit } = query;

  const conditions = ['so.id_own_project = $1'];
  const values: unknown[] = [id_own_project];
  const add = (sql: (param: string) => string, value: unknown) => {
    values.push(value);
    conditions.push(sql(`$${values.length}`));
  };

  if (search) {
    add((p) => `(so.numero ILIKE '%' || ${p}::text || '%' OR so.cliente_nombre ILIKE '%' || ${p}::text || '%')`, escapeLike(search));
  }
  if (estado) add((p) => `so.estado = ${p}::sales_order_status`, estado);
  if (id_customer) add((p) => `so.id_customer = ${p}::bigint`, id_customer);
  if (atrasado !== undefined) add((p) => `so.atrasado = ${p}::boolean`, atrasado);
  if (origen) add((p) => `(${ORIGEN_EXPRESSION}) = ${p}::text`, origen);
  if (fecha_desde) add((p) => `so.fecha >= ${p}::date`, fecha_desde);
  if (fecha_hasta) add((p) => `so.fecha <= ${p}::date`, fecha_hasta);

  const where = conditions.join(' AND ');
  const filterValues = [...values];
  const offset = (page - 1) * limit;

  const [countResult, pageResult] = await Promise.all([
    db.query(`SELECT count(*)::int AS total FROM v_sales_orders so WHERE ${where}`, filterValues),
    db.query(
      `${SELECT_ORDER_FROM_VIEW} WHERE ${where} ${LIST_ORDER_BY}
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...filterValues, limit, offset]
    ),
  ]);

  const total = Number(countResult.rows[0]?.total ?? 0);
  const data = await withLines(db, pageResult.rows);
  return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

// --------------------------------------------------------------------------
// Writes
// --------------------------------------------------------------------------

// One statement for every line, so the AFTER-statement trigger recalculates
// the order total once. A null precio_unitario lets the DB trigger use the
// product's precio_venta_linea. WITH ORDINALITY keeps the request's line order.
const insertLines = (client: Queryable, id: string, lineas: OrderLineInput[]) =>
  client.query(
    `INSERT INTO sales_order_lines (id_sales_order, id_product, id_service, cantidad, precio_unitario)
     SELECT $1::bigint, l.id_product, l.id_service, l.cantidad, l.precio_unitario
     FROM unnest($2::bigint[], $3::bigint[], $4::int[], $5::numeric[]) WITH ORDINALITY AS l(id_product, id_service, cantidad, precio_unitario, ord)
     ORDER BY l.ord`,
    [
      id,
      lineas.map((l) => l.id_product ?? null),
      lineas.map((l) => l.id_service ?? null),
      lineas.map((l) => l.cantidad),
      lineas.map((l) => l.precio_unitario),
    ]
  );

const reread = async (client: Queryable, id: string, scope: Scope) => {
  const order = await findOrder(client, id, scope.id_own_project);
  if (!order) throw orderNotFound();
  return order;
};

// Contado no lleva plazo; crédito sin plazo toma el de por defecto (30 días).
export const plazoDe = (forma: 'contado' | 'credito', plazo: number | null | undefined): number | null =>
  forma === 'credito' ? (plazo ?? PLAZO_CREDITO_DEFECTO) : null;

// The DB forces new orders into 'Pendiente' and fills numero, cliente_nombre
// and the line snapshots. All three steps share one transaction.
// subtotal/descuento_monto/impuesto_monto/total are never written: the
// trigger computes them. The header goes in with subtotal 0, so a fixed
// discount is only checked against the lines at COMMIT (deferred trigger).
export const createSalesOrder = (db: Db, scope: Scope, input: OrderBody) =>
  withTransaction(db, async (client) => {
    const medio = input.id_medio_pago ? await resolveMedio(client, scope.id_own_project, input.id_medio_pago, input.condicion_pago ?? null) : null;
    const { rows } = await client.query(
      `INSERT INTO sales_orders
         (id_own_project, id_customer, fecha, fecha_entrega, notas, created_by_user_id,
          descuento_tipo, descuento_valor, impuesto_tipo, impuesto_valor, costo_envio, condicion_pago,
          medio_pago_tipo, medio_pago_nombre, forma_pago, plazo_dias)
       VALUES ($1, $2::bigint, $3::date, $4::date, $5, $6, $7, $8::numeric, $9, $10::numeric, $11::numeric, $12, $13, $14, $15, $16)
       RETURNING id_sales_order::text AS id_sales_order`,
      [
        scope.id_own_project,
        input.id_customer,
        input.fecha,
        input.fecha_entrega,
        input.notas,
        scope.id_user,
        ...AJUSTES_COLUMNS.map((column) => input[column]),
        input.condicion_pago ?? null,
        medio?.tipo ?? null,
        medio?.nombre ?? null,
        input.forma_pago,
        plazoDe(input.forma_pago, input.plazo_dias),
      ]
    );
    const id = rows[0].id_sales_order as string;

    // Antes de las líneas: el trigger de Dropi congela costo, porcentaje y
    // precio mínimo de cada línea (la ganancia sale de los precios del pedido).
    if (input.dropshipper) await asociarDropshipper(client, scope, id, input, medio);

    await insertLines(client, id, input.lineas);
    return reread(client, id, scope);
  });

// --------------------------------------------------------------------------
// Medios de pago de la tienda y dropshippers (2026-11-21)
// --------------------------------------------------------------------------

export type MedioPagoTienda = { id: string; tipo: string; nombre: string; datos: string; contra_entrega: boolean; anticipado: boolean };
export type DropshipperAsociable = { id: string; nombre_tienda: string; nombre_completo: string };

// Lo que el formulario del pedido manual necesita: los medios de pago activos de
// la tienda y, si es la tienda proveedora de Dropi, sus dropshippers aprobados
// (sin datos de contacto ni de pago).
export const getOrderOptions = async (
  db: Db,
  idOwnProject: number
): Promise<{ medios: MedioPagoTienda[]; dropshippers: DropshipperAsociable[] }> => {
  const [medios, dropshippers] = await Promise.all([
    db.query(
      `SELECT id_payment_method::text AS id, tipo, nombre, coalesce(datos, '') AS datos, contra_entrega, anticipado
         FROM store_payment_methods
        WHERE id_own_project = $1::bigint AND activo
        ORDER BY orden, id_payment_method`,
      [idOwnProject]
    ),
    db.query(
      `SELECT id_dropshipper::text AS id, nombre_tienda, nombre_completo
         FROM dropshippers
        WHERE estado = 'aprobado' AND $1::bigint = dropi_proveedor()
        ORDER BY lower(nombre_tienda), id_dropshipper`,
      [idOwnProject]
    ),
  ]);
  return { medios: medios.rows as MedioPagoTienda[], dropshippers: dropshippers.rows as DropshipperAsociable[] };
};

type MedioResuelto = { tipo: string; nombre: string; datos: string };

// El medio debe ser de la tienda, estar activo y servir para la condición escogida.
const resolveMedio = async (
  client: Queryable,
  idOwnProject: number,
  idMedio: string,
  condicion: 'anticipado' | 'contra_entrega' | null
): Promise<MedioResuelto> => {
  const { rows } = await client.query(
    `SELECT tipo, nombre, coalesce(datos, '') AS datos, contra_entrega, anticipado
       FROM store_payment_methods
      WHERE id_payment_method = $1::bigint AND id_own_project = $2::bigint AND activo`,
    [idMedio, idOwnProject]
  );
  const m = rows[0];
  if (!m || (condicion === 'contra_entrega' && !m.contra_entrega) || (condicion === 'anticipado' && !m.anticipado)) {
    throw new SalesOrderError(400, 'PV_MEDIO_PAGO_NO_DISPONIBLE', 'Ese medio de pago no está disponible para esa condición de pago');
  }
  return { tipo: String(m.tipo), nombre: String(m.nombre), datos: String(m.datos) };
};

// Celular con indicativo, como en Dropi: un celular colombiano de 10 dígitos
// que empieza por 3 recibe el 57.
const celularDropi = (telefono: string) => {
  const d = telefono.replace(/\D/g, '');
  return /^3[0-9]{9}$/.test(d) ? `57${d}` : d;
};

// La venta queda a nombre del dropshipper (dropi_orders, origen 'manual'). La BD
// valida que esté aprobado y que la tienda sea la proveedora de Dropi.
const asociarDropshipper = async (client: Queryable, scope: Scope, id: string, input: OrderBody, medio: MedioResuelto | null) => {
  const ds = input.dropshipper!;
  const { rows } = await client.query(
    `SELECT nombre, telefono, direccion FROM customers WHERE id_customer = $1::bigint AND id_own_project = $2`,
    [input.id_customer, scope.id_own_project]
  );
  const cliente = rows[0];
  if (!cliente) throw new SalesOrderError(400, 'PV_CLIENTE_NO_ENCONTRADO', 'El cliente no existe');
  const telefono = celularDropi(String(cliente.telefono ?? ''));
  if (!/^[0-9]{10,15}$/.test(telefono)) {
    throw new SalesOrderError(400, 'PV_CLIENTE_SIN_CELULAR', 'Para darle la venta a un dropshipper, el cliente necesita un celular válido');
  }
  const direccion = String(cliente.direccion ?? '').trim().slice(0, 200);
  if (direccion.length < 5) {
    throw new SalesOrderError(400, 'PV_CLIENTE_SIN_DIRECCION', 'Para darle la venta a un dropshipper, el cliente necesita una dirección');
  }
  const nombre = String(cliente.nombre ?? '').trim().slice(0, 120).padEnd(3, '.');
  await client.query(
    `INSERT INTO dropi_orders (id_sales_order, id_dropshipper, origen, cliente_nombre, cliente_telefono, direccion, id_city, notas,
                               condicion_pago, medio_pago_tipo, medio_pago_nombre, medio_pago_datos)
     VALUES ($1::bigint, $2::bigint, 'manual', $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      ds.id_dropshipper,
      nombre,
      telefono,
      direccion,
      ds.id_city,
      input.notas.slice(0, 500),
      input.condicion_pago ?? null,
      medio?.tipo ?? null,
      medio?.nombre ?? null,
      medio ? medio.datos.slice(0, 500) : null,
    ]
  );
};

// Cómo pagó el cliente: se corrige en cualquier estado (salvo cancelado o
// eliminado), también si vino del marketplace o ya está facturado. Los triggers
// de la base no lo bloquean porque no cambia cabecera, líneas ni totales.
export const cambiarPagoPedido = (
  db: Db,
  scope: Scope,
  id: string,
  input: { condicion_pago: 'anticipado' | 'contra_entrega' | null; id_medio_pago: string | null }
) =>
  withTransaction(db, async (client) => {
    const medio = input.id_medio_pago ? await resolveMedio(client, scope.id_own_project, input.id_medio_pago, input.condicion_pago) : null;
    const r = await client.query(
      `UPDATE sales_orders SET condicion_pago = $1, medio_pago_tipo = $2, medio_pago_nombre = $3, updated_by_user_id = $4
        WHERE id_sales_order = $5 AND id_own_project = $6 AND deleted_at IS NULL AND estado <> 'Cancelado'`,
      [input.condicion_pago, medio?.tipo ?? null, medio?.nombre ?? null, scope.id_user, id, scope.id_own_project]
    );
    if (!r.rowCount) throw orderNotFound();
  }).then(() => getSalesOrder(db, id, scope.id_own_project));

// Header update -> drop all lines -> insert the new ones. The DB rejects each
// step once the order is Entregado or Cancelado (PV_PEDIDO_NO_EDITABLE), which
// rolls the whole thing back. Editing never changes the state.
// Adjustments left out of the body (undefined) are not in the SET, so they
// keep their current value.
export const updateSalesOrder = (db: Db, scope: Scope, id: string, input: UpdateOrderBody) =>
  withTransaction(db, async (client) => {
    const values: unknown[] = [input.id_customer, input.fecha, input.fecha_entrega, input.notas];
    const ajustes = AJUSTES_COLUMNS.filter((column) => input[column] !== undefined).map((column) => {
      values.push(input[column]);
      return `, ${column} = $${values.length}${column.endsWith('_tipo') ? '' : '::numeric'}`;
    });
    if (input.condicion_pago !== undefined) {
      values.push(input.condicion_pago);
      ajustes.push(`, condicion_pago = $${values.length}`);
    }
    if (input.forma_pago !== undefined) {
      values.push(input.forma_pago, plazoDe(input.forma_pago, input.plazo_dias));
      ajustes.push(`, forma_pago = $${values.length - 1}, plazo_dias = $${values.length}::int`);
    }
    if (input.id_medio_pago !== undefined) {
      let condicion = input.condicion_pago;
      if (condicion === undefined) {
        const actual = await client.query(`SELECT condicion_pago FROM sales_orders WHERE id_sales_order = $1 AND id_own_project = $2`, [id, scope.id_own_project]);
        condicion = actual.rows[0]?.condicion_pago ?? null;
      }
      const medio = input.id_medio_pago ? await resolveMedio(client, scope.id_own_project, input.id_medio_pago, condicion ?? null) : null;
      values.push(medio?.tipo ?? null, medio?.nombre ?? null);
      ajustes.push(`, medio_pago_tipo = $${values.length - 1}, medio_pago_nombre = $${values.length}`);
    }
    const n = values.length;
    const header = await client.query(
      `UPDATE sales_orders
       SET id_customer = $1::bigint, fecha = $2::date, fecha_entrega = $3::date, notas = $4${ajustes.join('')},
           updated_by_user_id = $${n + 1}
       WHERE id_sales_order = $${n + 2} AND id_own_project = $${n + 3} AND deleted_at IS NULL`,
      [...values, scope.id_user, id, scope.id_own_project]
    );
    if (!header.rowCount) throw orderNotFound();

    await client.query(`DELETE FROM sales_order_lines WHERE id_sales_order = $1`, [id]);
    await insertLines(client, id, input.lineas);
    return reread(client, id, scope);
  });

// The DB trigger enforces the state machine (PV_TRANSICION_INVALIDA) and sets
// entregado_en on 'Entregado'.
export const transitionSalesOrder = (db: Db, scope: Scope, id: string, accion: Transicion) =>
  withTransaction(db, async (client) => {
    const result = await client.query(
      `UPDATE sales_orders SET estado = $1::sales_order_status, updated_by_user_id = $2
       WHERE id_sales_order = $3 AND id_own_project = $4 AND deleted_at IS NULL`,
      [TRANSICIONES[accion], scope.id_user, id, scope.id_own_project]
    );
    if (!result.rowCount) throw orderNotFound();
    return reread(client, id, scope);
  });

// Emite la factura de venta del pedido. El INSERT es todo lo que hace la API:
// trg_fv_10_insert bloquea el pedido (FOR SHARE), lo valida (FV_PEDIDO_CANCELADO,
// FV_PEDIDO_YA_FACTURADO, FV_PEDIDO_SIN_TOTAL...) y fija numero (FV-0001 por
// proyecto), cliente y total copiados del pedido. Desde ese momento la BD bloquea
// cancelar, eliminar o cambiar cliente/líneas/ajustes del pedido (FV_PEDIDO_FACTURADO);
// avanzar de estado sí se permite. Con descuenta_inventario (por defecto) la BD
// resta del stock lo del pedido en el mismo INSERT (FV_STOCK_INSUFICIENTE si no
// alcanza: no se crea la factura).
export const invoiceSalesOrder = (db: Db, scope: Scope, id: string, input: InvoiceBody) =>
  withTransaction(db, async (client) => {
    const exists = await client.query(
      `SELECT 1 FROM sales_orders WHERE id_sales_order = $1 AND id_own_project = $2 AND deleted_at IS NULL`,
      [id, scope.id_own_project]
    );
    if (!exists.rowCount) throw orderNotFound();
    await client.query(
      `INSERT INTO sales_invoices
         (id_own_project, id_sales_order, fecha_emision, fecha_vencimiento, notas, descuenta_inventario, created_by_user_id)
       VALUES ($1, $2::bigint, $3::date, $4::date, $5, $6, $7)`,
      [scope.id_own_project, id, input.fecha_emision, input.fecha_vencimiento, input.notas, input.descuenta_inventario, scope.id_user]
    );
    return reread(client, id, scope);
  });

// Edit the dates and notes of the live invoice of the order.
export const updateSalesInvoice = (db: Db, scope: Scope, id: string, input: UpdateInvoiceBody) =>
  withTransaction(db, async (client) => {
    const idInvoice = await findInvoiceId(client, scope.id_own_project, id);
    await client.query(
      `UPDATE sales_invoices
          SET fecha_emision = $2::date, fecha_vencimiento = $3::date, notas = $4, updated_by_user_id = $5
        WHERE id_sales_invoice = $1::bigint`,
      [idInvoice, input.fecha_emision, input.fecha_vencimiento, input.notas, scope.id_user]
    );
    return reread(client, id, scope);
  });

// Soft delete. The DB trigger only allows it in 'Pendiente' (PV_BORRADO_NO_PERMITIDO).
// v_sales_orders hides the row from now on, so the response comes from
// RETURNING on the base table.
export const deleteSalesOrder = async (db: Db, scope: Scope, id: string) => {
  const result = await db.query(
    `UPDATE sales_orders so SET deleted_at = now(), deleted_by_user_id = $1
     WHERE so.id_sales_order = $2 AND so.id_own_project = $3 AND so.deleted_at IS NULL
     RETURNING ${orderColumns(ATRASADO_EXPRESSION, ORIGEN_EXPRESSION)}`,
    [scope.id_user, id, scope.id_own_project]
  );
  if (!result.rowCount) throw orderNotFound();
  const [order] = await withLines(db, result.rows);
  return order;
};
