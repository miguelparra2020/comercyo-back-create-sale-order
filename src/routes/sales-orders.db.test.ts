// Integration tests against the real sales_orders tables (supabase-tiendas,
// migrations 20261015031310_create_sales_orders and
// 20261017034032_sales_orders_ajustes). Run with `npm run test:db` -
// needs the DATABASE_* / TIENDAS_DB_REF vars in .env.
//
// Everything runs inside ONE transaction that is always rolled back, so no
// row is ever left in the database (the PED-xxxx counter rolls back too).
// Each statement is wrapped in a SAVEPOINT so an expected error doesn't abort
// the rest of the transaction, and the service's own BEGIN/COMMIT/ROLLBACK
// become a SAVEPOINT / RELEASE / ROLLBACK TO inside it.
//
// While it runs, the project's row in sales_order_counters stays locked, so a
// real sales order of that project would wait a few seconds.
import 'dotenv/config';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { Client } from 'pg';

const holder: { client?: Client } = {};
let savepoint = 0;

// pg's Client queues queries, but the savepoint wrapper is several queries
// long; listSalesOrders fires two in parallel, so run one wrapper at a time.
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
};

const query = (sql: string, params?: unknown[]) =>
  serial(async () => {
    const client = holder.client!;
    const name = `sp_${++savepoint}`;
    await client.query(`SAVEPOINT ${name}`);
    try {
      const result = await client.query(sql, params);
      await client.query(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  });

// RELEASE SAVEPOINT does not fire deferred constraint triggers (they wait for
// the real COMMIT), so the emulated COMMIT forces them with SET CONSTRAINTS
// ALL IMMEDIATE: trg_so_70_ajustes (PV_DESCUENTO_EXCEDE_SUBTOTAL) then fails
// at the same point it would in production. BEGIN puts them back to deferred.
const connect = async () => {
  const name = `tx_${++savepoint}`;
  const statements: Record<string, string[]> = {
    BEGIN: [`SAVEPOINT ${name}`, 'SET CONSTRAINTS ALL DEFERRED'],
    COMMIT: ['SET CONSTRAINTS ALL IMMEDIATE', 'SET CONSTRAINTS ALL DEFERRED', `RELEASE SAVEPOINT ${name}`],
    ROLLBACK: [`ROLLBACK TO SAVEPOINT ${name}`],
  };
  return {
    query: (sql: string, params?: unknown[]) =>
      serial(async () => {
        const tx = statements[sql.trim().toUpperCase()];
        if (!tx) return holder.client!.query(sql, params);
        let result;
        for (const statement of tx) result = await holder.client!.query(statement);
        return result!;
      }),
    release: () => {},
  };
};

vi.mock('../config/db', () => ({ getUsersDb: () => ({ query, connect }) }));

import { registerSalesOrdersRoutes } from './sales-orders.routes';
import { registerSalesInvoicePaymentsRoutes } from './sales-invoice-payments.routes';
import { registerSalesReturnsRoutes } from './sales-returns.routes';
import { registerSalesExpensesRoutes } from './sales-expenses.routes';
import { validationHook } from '../lib/validation-hook';
import { errorHandler } from '../lib/error-handler';
import { mapSalesOrderError } from '../lib/pv-errors';

let PROJECT_A = 0;
let PROJECT_B = 0;
let ID_USER = 0;

// Fixtures created inside the rolled-back transaction.
const F = {
  cliente: '',
  clienteLista: '',
  clienteInactivo: '',
  clienteOtroProyecto: '',
  resma: '', // precio_venta_linea 18000
  lapicero: '', // precio_venta_linea 2500
  cuaderno: '', // precio_venta_linea 9990
  productoOtroProyecto: '',
};

const NOMBRE_CLIENTE = 'Cliente PV Test Zq';
const NOMBRE_CLIENTE_LISTA = 'Lista PV Kx Ñandú';

function buildApp(id_own_project: number) {
  const app = new OpenAPIHono<any>({ defaultHook: validationHook });
  app.use('*', async (c, next) => {
    c.set('id_user', ID_USER);
    c.set('id_own_project', id_own_project);
    await next();
  });
  registerSalesOrdersRoutes(app);
  registerSalesInvoicePaymentsRoutes(app);
  registerSalesReturnsRoutes(app);
  registerSalesExpensesRoutes(app);
  app.onError(errorHandler);
  return app;
}

type App = ReturnType<typeof buildApp>;

const call = async (app: App, path: string, method = 'GET', body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const pedido = (overrides: Record<string, unknown> = {}) => ({
  id_customer: F.cliente,
  fecha: '2026-10-15',
  fecha_entrega: '2099-12-31',
  notas: 'Pedido de prueba',
  lineas: [{ id_product: F.resma, cantidad: 1 }],
  ...overrides,
});

describe('sales orders against the real database (rolled back)', () => {
  let a: App;
  let b: App;

  const crear = async (overrides: Record<string, unknown> = {}) => {
    const res = await call(a, '/sales-orders', 'POST', pedido(overrides));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data;
  };

  const accion = (id: string, nombre: string, app = a) => call(app, `/sales-orders/${id}/${nombre}`, 'POST');

  beforeAll(async () => {
    const env = (k: string) => process.env[k]?.trim() ?? '';
    holder.client = new Client({
      connectionString: `${env('DATABASE_BASE')}${env('TIENDAS_DB_REF')}:${env('DATABASE_PASSWORD')}${env('DATABASE_HOST')}`,
      ssl: { rejectUnauthorized: false },
    });
    await holder.client.connect();
    await holder.client.query('BEGIN');

    // Project A is one that already has a product: new test products copy its
    // category/warehouse/etiquetas so they satisfy the productos constraints.
    const template = await holder.client.query(
      `SELECT id_product, id_own_project FROM productos WHERE deleted_at IS NULL ORDER BY id_product LIMIT 1`
    );
    const users = await holder.client.query('SELECT id_user FROM users ORDER BY id_user LIMIT 1');
    if (!template.rowCount || !users.rowCount) {
      throw new Error('The database needs at least 1 product and 1 user to run these tests');
    }
    PROJECT_A = Number(template.rows[0].id_own_project);
    const other = await holder.client.query(
      'SELECT id_own_project FROM own_projects WHERE id_own_project <> $1 ORDER BY id_own_project LIMIT 1',
      [PROJECT_A]
    );
    if (!other.rowCount) throw new Error('The database needs at least 2 own_projects to run these tests');
    PROJECT_B = Number(other.rows[0].id_own_project);
    ID_USER = users.rows[0].id_user;

    const customer = async (project: number, nombre: string, active = true) =>
      (
        await holder.client!.query(
          `INSERT INTO customers (id_own_project, nombre, email, telefono, direccion, active)
           VALUES ($1, $2, $3, '300 123 4567', 'Calle 1 # 2-3', $4)
           RETURNING id_customer::text AS id`,
          [project, nombre, `pv.${++savepoint}@zz-test.example`, active]
        )
      ).rows[0].id as string;

    const product = async (project: number, nombre: string, sku: string, precio: number) =>
      (
        await holder.client!.query(
          `INSERT INTO productos
             (id_own_project, nombre, sku, precio_costo, precio_venta_linea, precio_venta_fisico, stock,
              id_category, etiquetas, id_warehouse, id_sales_point, descripcion)
           SELECT $1, $2, $3, 1000, $4, $4, 1000, id_category, etiquetas, id_warehouse, id_sales_point, descripcion
           FROM productos WHERE id_product = $5
           RETURNING id_product::text AS id`,
          [project, nombre, sku, precio, template.rows[0].id_product]
        )
      ).rows[0].id as string;

    F.cliente = await customer(PROJECT_A, NOMBRE_CLIENTE);
    F.clienteLista = await customer(PROJECT_A, NOMBRE_CLIENTE_LISTA);
    F.clienteInactivo = await customer(PROJECT_A, 'Cliente PV Inactivo', false);
    F.clienteOtroProyecto = await customer(PROJECT_B, 'Cliente PV Otro Proyecto');
    F.resma = await product(PROJECT_A, 'Resma carta PV test', 'PV-RES', 18000);
    F.lapicero = await product(PROJECT_A, 'Lapicero PV test', 'PV-LAP', 2500);
    F.cuaderno = await product(PROJECT_A, 'Cuaderno PV test', 'PV-CUA', 9990);
    F.productoOtroProyecto = await product(PROJECT_B, 'Producto PV otro proyecto', 'PV-OTRO', 5000);

    a = buildApp(PROJECT_A);
    b = buildApp(PROJECT_B);
  }, 30_000);

  afterAll(async () => {
    if (holder.client) {
      await holder.client.query('ROLLBACK');
      await holder.client.end();
    }
  });

  it('crea y relee: número PED-xxxx consecutivo, snapshots, total, orden de líneas y auditoría', async () => {
    const res = await call(a, '/sales-orders', 'POST', pedido({
      lineas: [
        { id_product: F.lapicero, cantidad: 3, precio_unitario: 2000 },
        { id_product: Number(F.resma), cantidad: 2, precio_unitario: 18000 },
      ],
    }));

    expect(res.status).toBe(201);
    const data = res.body.data;
    expect(data).toMatchObject({
      id_own_project: PROJECT_A,
      id_customer: F.cliente,
      cliente_nombre: NOMBRE_CLIENTE,
      fecha: '2026-10-15',
      fecha_entrega: '2099-12-31',
      notas: 'Pedido de prueba',
      estado: 'Pendiente',
      total: '42000.00',
      atrasado: false,
      entregado_en: null,
    });
    // Inserting the lines makes the AFTER trigger recompute the header total,
    // so set_timestamps already filled updated_at on a brand-new order.
    expect(data.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(typeof data.id_sales_order).toBe('string');
    expect(typeof data.id_customer).toBe('string');
    expect(data.numero).toMatch(/^PED-\d{4,}$/);
    expect(new Date(data.created_at).toISOString()).toBe(data.created_at);
    expect(data.lineas).toEqual([
      {
        id_sales_order_line: expect.any(String),
        id_product: F.lapicero,
        producto_nombre: 'Lapicero PV test',
        referencia: 'PV-LAP',
        cantidad: 3,
        precio_unitario: '2000.00',
        subtotal: '6000.00',
        costo_unitario: '1000.00',
      },
      {
        id_sales_order_line: expect.any(String),
        id_product: F.resma,
        producto_nombre: 'Resma carta PV test',
        referencia: 'PV-RES',
        cantidad: 2,
        precio_unitario: '18000.00',
        subtotal: '36000.00',
        costo_unitario: '1000.00',
      },
    ]);

    const got = await call(a, `/sales-orders/${data.id_sales_order}`);
    expect(got.status).toBe(200);
    expect(got.body.data).toEqual(data);

    const raw = await query('SELECT created_by_user_id, updated_by_user_id FROM sales_orders WHERE id_sales_order = $1', [data.id_sales_order]);
    expect(raw.rows[0]).toEqual({ created_by_user_id: ID_USER, updated_by_user_id: null });

    // El siguiente pedido del proyecto toma el número siguiente.
    const next = await crear();
    expect(Number(next.numero.slice(4))).toBe(Number(data.numero.slice(4)) + 1);
  });

  it('costo_unitario: lo pone la BD con el costo del producto y no cambia si el costo sube', async () => {
    const data = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 2, costo_unitario: 1 }] });
    expect(data.lineas[0].costo_unitario).toBe('1000.00');

    await query('UPDATE productos SET precio_costo = 4000 WHERE id_product = $1', [F.cuaderno]);
    const got = await call(a, `/sales-orders/${data.id_sales_order}`);
    expect(got.body.data.lineas[0].costo_unitario).toBe('1000.00');

    // Un pedido nuevo toma el costo de ese momento.
    const nuevo = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 1 }] });
    expect(nuevo.lineas[0].costo_unitario).toBe('4000.00');
    await query('UPDATE productos SET precio_costo = 1000 WHERE id_product = $1', [F.cuaderno]);
  });

  it('precio_unitario null o ausente usa el precio_venta_linea del producto', async () => {
    const data = await crear({
      lineas: [
        { id_product: F.cuaderno, cantidad: 2, precio_unitario: null },
        { id_product: F.resma, cantidad: 1 },
      ],
    });
    expect(data.lineas.map((l: any) => [l.precio_unitario, l.subtotal])).toEqual([
      ['9990.00', '19980.00'],
      ['18000.00', '18000.00'],
    ]);
    expect(data.total).toBe('37980.00');

    const raw = await query('SELECT precio_venta_linea::numeric(14,2)::text AS p FROM productos WHERE id_product = $1', [F.cuaderno]);
    expect(raw.rows[0].p).toBe('9990.00');
  });

  it('edita en Pendiente y en En preparación (reemplaza todas las líneas, no cambia el estado)', async () => {
    const created = await crear({ lineas: [{ id_product: F.resma, cantidad: 1 }, { id_product: F.lapicero, cantidad: 1 }] });

    const edited = await call(a, `/sales-orders/${created.id_sales_order}`, 'PUT', pedido({
      fecha_entrega: '2099-12-30',
      notas: '  editado  ',
      lineas: [{ id_product: F.cuaderno, cantidad: 1, precio_unitario: 1000 }],
    }));
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      id_sales_order: created.id_sales_order,
      numero: created.numero,
      estado: 'Pendiente',
      notas: 'editado',
      fecha_entrega: '2099-12-30',
      total: '1000.00',
    });
    expect(edited.body.data.lineas.map((l: any) => l.id_product)).toEqual([F.cuaderno]);
    expect(edited.body.data.updated_at).not.toBeNull();
    const raw = await query('SELECT updated_by_user_id FROM sales_orders WHERE id_sales_order = $1', [created.id_sales_order]);
    expect(raw.rows[0].updated_by_user_id).toBe(ID_USER);

    expect((await accion(created.id_sales_order, 'prepare')).status).toBe(200);

    const again = await call(a, `/sales-orders/${created.id_sales_order}`, 'PUT', pedido({
      lineas: [{ id_product: F.resma, cantidad: 1 }, { id_product: F.lapicero, cantidad: 2 }],
    }));
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ estado: 'En preparación', total: '23000.00' });
    expect(again.body.data.lineas.map((l: any) => l.id_product)).toEqual([F.resma, F.lapicero]);
  });

  it('recorre todas las transiciones válidas y rechaza las inválidas', async () => {
    const { id_sales_order: id, numero } = await crear();

    const deliverTooSoon = await accion(id, 'deliver');
    expect(deliverTooSoon.status).toBe(409);
    expect(deliverTooSoon.body).toEqual({
      success: false,
      error: 'Conflict',
      message: `El pedido ${numero} no puede pasar de Pendiente a Entregado.`,
      code: 'PV_TRANSICION_INVALIDA',
    });

    const prepared = await accion(id, 'prepare');
    expect(prepared.status).toBe(200);
    expect(prepared.body.data).toMatchObject({ estado: 'En preparación', entregado_en: null });
    expect(prepared.body.data.lineas).toHaveLength(1);

    const shipped = await accion(id, 'ship');
    expect(shipped.status).toBe(200);
    expect(shipped.body.data).toMatchObject({ estado: 'En camino', entregado_en: null });

    // En camino todavía se edita (2026-12-11: mientras no se haya entregado).
    const edit = await call(a, `/sales-orders/${id}`, 'PUT', pedido());
    expect(edit.status).toBe(200);

    const delivered = await accion(id, 'deliver');
    expect(delivered.status).toBe(200);
    expect(delivered.body.data.estado).toBe('Entregado');
    expect(delivered.body.data.entregado_en).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const raw = await query('SELECT updated_by_user_id FROM sales_orders WHERE id_sales_order = $1', [id]);
    expect(raw.rows[0].updated_by_user_id).toBe(ID_USER);

    // Entregado es final.
    const cancel = await accion(id, 'cancel');
    expect(cancel.status).toBe(409);
    expect(cancel.body.code).toBe('PV_TRANSICION_INVALIDA');
    expect((await call(a, `/sales-orders/${id}`)).body.data.estado).toBe('Entregado');
  });

  it('cancela desde Pendiente, En preparación y En camino; Cancelado es final', async () => {
    const pendiente = await crear();
    const preparacion = await crear();
    const camino = await crear();
    await accion(preparacion.id_sales_order, 'prepare');
    await accion(camino.id_sales_order, 'prepare');
    await accion(camino.id_sales_order, 'ship');

    for (const p of [pendiente, preparacion, camino]) {
      const res = await accion(p.id_sales_order, 'cancel');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ estado: 'Cancelado', entregado_en: null });
    }
    expect((await accion(pendiente.id_sales_order, 'prepare')).body.code).toBe('PV_TRANSICION_INVALIDA');
  });

  it('borra solo en Pendiente (borrado lógico) y luego responde 404', async () => {
    const enPreparacion = await crear();
    await accion(enPreparacion.id_sales_order, 'prepare');
    const blocked = await call(a, `/sales-orders/${enPreparacion.id_sales_order}`, 'DELETE');
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('PV_BORRADO_NO_PERMITIDO');

    const pendiente = await crear();
    const deleted = await call(a, `/sales-orders/${pendiente.id_sales_order}`, 'DELETE');
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.id_sales_order).toBe(pendiente.id_sales_order);

    const raw = await query(
      'SELECT deleted_at IS NOT NULL AS borrado, deleted_by_user_id FROM sales_orders WHERE id_sales_order = $1',
      [pendiente.id_sales_order]
    );
    expect(raw.rows[0]).toEqual({ borrado: true, deleted_by_user_id: ID_USER });

    for (const [method, suffix] of [['GET', ''], ['DELETE', ''], ['POST', '/prepare']]) {
      const res = await call(a, `/sales-orders/${pendiente.id_sales_order}${suffix}`, method);
      expect(res.status, `${method} ${suffix}`).toBe(404);
      expect(res.body.code).toBe('PV_PEDIDO_NO_ENCONTRADO');
    }
    expect((await call(a, `/sales-orders/${pendiente.id_sales_order}`, 'PUT', pedido())).status).toBe(404);
  });

  it('rechaza un cliente de otro proyecto o inactivo sin dejar el pedido creado', async () => {
    const otro = await call(a, '/sales-orders', 'POST', pedido({ id_customer: F.clienteOtroProyecto }));
    expect(otro.status).toBe(400);
    expect(otro.body).toEqual({
      success: false,
      error: 'Bad Request',
      message: `El cliente ${F.clienteOtroProyecto} no pertenece al proyecto del pedido.`,
      code: 'PV_CLIENTE_OTRO_PROYECTO',
    });

    const inactivo = await call(a, '/sales-orders', 'POST', pedido({ id_customer: F.clienteInactivo }));
    expect(inactivo.status).toBe(400);
    expect(inactivo.body.code).toBe('PV_CLIENTE_INACTIVO');

    const noExiste = await call(a, '/sales-orders', 'POST', pedido({ id_customer: '999999999999' }));
    expect(noExiste.status).toBe(400);
    expect(noExiste.body.code).toBe('PV_CLIENTE_NO_ENCONTRADO');

    const raw = await query('SELECT count(*)::int AS n FROM sales_orders WHERE id_customer = ANY($1::bigint[])', [
      [F.clienteOtroProyecto, F.clienteInactivo],
    ]);
    expect(raw.rows[0].n).toBe(0);
  });

  it('un producto de otro proyecto deshace también la cabecera (atomicidad)', async () => {
    const before = await query('SELECT count(*)::int AS n FROM sales_orders WHERE id_own_project = $1', [PROJECT_A]);
    const res = await call(a, '/sales-orders', 'POST', pedido({
      lineas: [{ id_product: F.resma, cantidad: 1 }, { id_product: F.productoOtroProyecto, cantidad: 1 }],
    }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PV_PRODUCTO_OTRO_PROYECTO');
    const after = await query('SELECT count(*)::int AS n FROM sales_orders WHERE id_own_project = $1', [PROJECT_A]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('producto repetido: la API lo rechaza antes y la BD también lo bloquea', async () => {
    const api = await call(a, '/sales-orders', 'POST', pedido({
      lineas: [{ id_product: F.resma, cantidad: 1 }, { id_product: Number(F.resma), cantidad: 2 }],
    }));
    expect(api.status).toBe(400);
    expect(api.body).toEqual({
      success: false,
      error: 'Bad Request',
      message: 'Línea 2: Este producto ya está en el pedido',
      code: 'PV_VALIDACION',
    });

    // Directo a la BD, saltando la validación del API.
    const { id_sales_order: id } = await crear({ lineas: [{ id_product: F.resma, cantidad: 1 }] });
    const err = await query(
      'INSERT INTO sales_order_lines (id_sales_order, id_product, cantidad) VALUES ($1, $2, 1)',
      [id, F.resma]
    ).catch((e) => e);
    expect(err.code).toBe('P0001');
    expect(err.detail).toBe('PV_PRODUCTO_REPETIDO');
    expect(mapSalesOrderError(err)).toMatchObject({ status: 400, body: { code: 'PV_PRODUCTO_REPETIDO' } });
  });

  it('aísla proyectos: otro proyecto recibe 404 y nunca lo lista', async () => {
    const own = await crear();
    for (const [method, suffix, body] of [
      ['GET', '', undefined],
      ['PUT', '', pedido()],
      ['POST', '/prepare', undefined],
      ['POST', '/cancel', undefined],
      ['DELETE', '', undefined],
    ] as const) {
      const res = await call(b, `/sales-orders/${own.id_sales_order}${suffix}`, method, body);
      expect(res.status, `${method} ${suffix}`).toBe(404);
    }
    const list = await call(b, `/sales-orders?id_customer=${F.cliente}`);
    expect(list.body.data).toEqual([]);
    expect((await call(a, `/sales-orders/${own.id_sales_order}`)).body.data.estado).toBe('Pendiente');
  });

  it('lista con filtros, orden fecha DESC + número DESC, paginación y líneas agrupadas', async () => {
    const viejo = await crear({ id_customer: F.clienteLista, fecha: '2026-01-10', fecha_entrega: '2026-01-11' });
    const medio = await crear({ id_customer: F.clienteLista, fecha: '2026-05-10', fecha_entrega: '2099-01-01', lineas: [{ id_product: F.resma, cantidad: 1 }, { id_product: F.lapicero, cantidad: 1 }] });
    const nuevo1 = await crear({ id_customer: F.clienteLista, fecha: '2026-09-10', fecha_entrega: '2099-01-01' });
    const nuevo2 = await crear({ id_customer: F.clienteLista, fecha: '2026-09-10', fecha_entrega: '2099-01-01' });
    await accion(medio.id_sales_order, 'prepare');

    const all = await call(a, `/sales-orders?id_customer=${F.clienteLista}`);
    expect(all.status).toBe(200);
    expect(all.body.pagination).toEqual({ page: 1, limit: 10, total: 4, totalPages: 1 });
    expect(all.body.data.map((o: any) => o.id_sales_order)).toEqual([
      nuevo2.id_sales_order,
      nuevo1.id_sales_order,
      medio.id_sales_order,
      viejo.id_sales_order,
    ]);
    expect(all.body.data[2].lineas.map((l: any) => l.id_product)).toEqual([F.resma, F.lapicero]);
    expect(all.body.data.every((o: any) => o.lineas.length > 0)).toBe(true);

    const page2 = await call(a, `/sales-orders?id_customer=${F.clienteLista}&limit=3&page=2`);
    expect(page2.body.pagination).toEqual({ page: 2, limit: 3, total: 4, totalPages: 2 });
    expect(page2.body.data.map((o: any) => o.id_sales_order)).toEqual([viejo.id_sales_order]);

    const search = await call(a, `/sales-orders?search=${encodeURIComponent('lista pv kx ñ')}`);
    expect(search.body.pagination.total).toBe(4);
    const byNumero = await call(a, `/sales-orders?search=${encodeURIComponent(medio.numero.toLowerCase())}`);
    expect(byNumero.body.data.map((o: any) => o.id_sales_order)).toContain(medio.id_sales_order);
    const literal = await call(a, `/sales-orders?search=${encodeURIComponent('PV_Kx')}`);
    expect(literal.body.data).toEqual([]); // "_" no es comodín

    const estado = await call(a, `/sales-orders?id_customer=${F.clienteLista}&estado=${encodeURIComponent('En preparación')}`);
    expect(estado.body.data.map((o: any) => o.id_sales_order)).toEqual([medio.id_sales_order]);

    // atrasado viene de la vista (current_date en UTC): la entrega de 'viejo' ya pasó.
    const atrasados = await call(a, `/sales-orders?id_customer=${F.clienteLista}&atrasado=true`);
    expect(atrasados.body.data.map((o: any) => o.id_sales_order)).toEqual([viejo.id_sales_order]);
    expect(atrasados.body.data[0].atrasado).toBe(true);

    const rango = await call(a, `/sales-orders?id_customer=${F.clienteLista}&fecha_desde=2026-05-01&fecha_hasta=2026-09-09`);
    expect(rango.body.data.map((o: any) => o.id_sales_order)).toEqual([medio.id_sales_order]);
  });

  // ---------------------------------------------------------------------------
  // Ajustes (migración 20261017034032_sales_orders_ajustes)
  // ---------------------------------------------------------------------------
  describe('ajustes: descuento, impuesto y envío', () => {
    const SIN_AJUSTES = { descuento_tipo: null, descuento_valor: 0, impuesto_tipo: null, impuesto_valor: 0, costo_envio: 0 };
    const AJUSTE_KEYS = [
      'descuento_tipo',
      'descuento_valor',
      'impuesto_tipo',
      'impuesto_valor',
      'costo_envio',
      'subtotal',
      'descuento_monto',
      'impuesto_monto',
      'total',
    ];

    it('crea con 10% de descuento, 19% de impuesto y 8000 de envío: la BD calcula subtotal, montos y total', async () => {
      const data = await crear({
        lineas: [
          { id_product: F.lapicero, cantidad: 2, precio_unitario: 2000 },
          { id_product: F.cuaderno, cantidad: 3, precio_unitario: 900 },
        ],
        descuento_tipo: 'porcentaje',
        descuento_valor: 10,
        impuesto_tipo: 'porcentaje',
        impuesto_valor: 19,
        costo_envio: 8000,
        // calculados: se ignoran
        subtotal: 1,
        descuento_monto: 1,
        impuesto_monto: 1,
        total: 1,
      });

      // 6700 - 670 = 6030; 6030 × 19% = 1145.70; 6030 + 1145.70 + 8000 = 15175.70
      expect(data).toMatchObject({
        descuento_tipo: 'porcentaje',
        descuento_valor: '10.00',
        impuesto_tipo: 'porcentaje',
        impuesto_valor: '19.00',
        costo_envio: '8000.00',
        subtotal: '6700.00',
        descuento_monto: '670.00',
        impuesto_monto: '1145.70',
        total: '15175.70',
      });
      expect((await call(a, `/sales-orders/${data.id_sales_order}`)).body.data).toEqual(data);
    });

    it('edita un pedido con descuento fijo reemplazando sus líneas en el mismo PUT', async () => {
      const created = await crear({
        lineas: [{ id_product: F.resma, cantidad: 1 }], // 18000
        descuento_tipo: 'valor',
        descuento_valor: 5000,
      });
      expect(created).toMatchObject({ subtotal: '18000.00', descuento_monto: '5000.00', total: '13000.00' });

      // Al borrar las líneas el subtotal es 0 por un momento (< descuento); el
      // trigger diferido solo mira el estado final. La línea sin precio usa el
      // del producto, así que este tope lo valida la BD y no zod.
      const edited = await call(a, `/sales-orders/${created.id_sales_order}`, 'PUT', pedido({
        lineas: [{ id_product: F.cuaderno, cantidad: 1 }], // 9990
        descuento_tipo: 'valor',
        descuento_valor: 5000,
        impuesto_tipo: 'valor',
        impuesto_valor: 500,
        costo_envio: 0,
      }));
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(edited.body.data).toMatchObject({
        descuento_tipo: 'valor',
        descuento_valor: '5000.00',
        subtotal: '9990.00',
        descuento_monto: '5000.00',
        impuesto_monto: '500.00',
        total: '5490.00',
      });
      expect(edited.body.data.lineas.map((l: any) => l.id_product)).toEqual([F.cuaderno]);
    });

    it('PUT sin los campos de ajustes conserva los valores guardados', async () => {
      const created = await crear({ descuento_tipo: 'porcentaje', descuento_valor: 10, costo_envio: 2000 });
      const edited = await call(a, `/sales-orders/${created.id_sales_order}`, 'PUT', pedido({ notas: 'cliente viejo' }));
      expect(edited.status).toBe(200);
      expect(edited.body.data).toMatchObject({
        notas: 'cliente viejo',
        descuento_tipo: 'porcentaje',
        descuento_valor: '10.00',
        costo_envio: '2000.00',
        subtotal: '18000.00',
        descuento_monto: '1800.00',
        total: '18200.00',
      });
    });

    it('descuento fijo mayor que las líneas -> 400 PV_DESCUENTO_EXCEDE_SUBTOTAL (desde el COMMIT) sin dejar el pedido', async () => {
      const before = await query('SELECT count(*)::int AS n FROM sales_orders WHERE id_own_project = $1', [PROJECT_A]);

      // Sin precio en la línea la API no puede comparar: lo rechaza el trigger diferido.
      const porBd = await call(a, '/sales-orders', 'POST', pedido({
        lineas: [{ id_product: F.resma, cantidad: 1 }], // 18000
        descuento_tipo: 'valor',
        descuento_valor: 18000.01,
      }));
      expect(porBd.status).toBe(400);
      expect(porBd.body).toEqual({
        success: false,
        error: 'Bad Request',
        message: 'El descuento no puede ser mayor al subtotal del pedido',
        code: 'PV_DESCUENTO_EXCEDE_SUBTOTAL',
      });

      // Con precio explícito lo ataja zod, con el mismo código y mensaje.
      const api = await call(a, '/sales-orders', 'POST', pedido({
        lineas: [{ id_product: F.resma, cantidad: 1, precio_unitario: 100 }],
        descuento_tipo: 'valor',
        descuento_valor: 100.01,
      }));
      expect(api.status).toBe(400);
      expect(api.body).toEqual(porBd.body);

      const after = await query('SELECT count(*)::int AS n FROM sales_orders WHERE id_own_project = $1', [PROJECT_A]);
      expect(after.rows[0].n).toBe(before.rows[0].n);

      // También al editar: bajar las líneas por debajo del descuento fijo.
      const created = await crear({ lineas: [{ id_product: F.resma, cantidad: 1 }], descuento_tipo: 'valor', descuento_valor: 10000 });
      const edit = await call(a, `/sales-orders/${created.id_sales_order}`, 'PUT', pedido({
        lineas: [{ id_product: F.lapicero, cantidad: 1 }], // 2500 < 10000, sin precio -> lo valida la BD
      }));
      expect(edit.status).toBe(400);
      expect(edit.body.code).toBe('PV_DESCUENTO_EXCEDE_SUBTOTAL');
      expect(edit.body.message).toBe('El descuento no puede ser mayor al subtotal del pedido');
      // rollback: el pedido sigue como estaba
      expect((await call(a, `/sales-orders/${created.id_sales_order}`)).body.data).toMatchObject({
        subtotal: '18000.00',
        total: '8000.00',
      });
    });

    it("editar ajustes en 'En camino' se puede (el domicilio, por ejemplo)", async () => {
      const { id_sales_order: id } = await crear();
      await accion(id, 'prepare');
      await accion(id, 'ship');

      // Solo cambia un ajuste: misma cabecera y mismas líneas.
      const res = await call(a, `/sales-orders/${id}`, 'PUT', pedido({ costo_envio: 3000 }));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ costo_envio: '3000.00' });
      expect((await call(a, `/sales-orders/${id}`)).body.data.costo_envio).toBe('0.00');
    });

    it('/prepare, /ship, /deliver y /cancel devuelven los 9 campos', async () => {
      const ajustes = { descuento_tipo: 'porcentaje', descuento_valor: 10, impuesto_tipo: 'valor', impuesto_valor: 1000, costo_envio: 500 };
      // 18000 - 1800 = 16200; + 1000 + 500 = 17700
      const esperado = {
        descuento_tipo: 'porcentaje',
        descuento_valor: '10.00',
        impuesto_tipo: 'valor',
        impuesto_valor: '1000.00',
        costo_envio: '500.00',
        subtotal: '18000.00',
        descuento_monto: '1800.00',
        impuesto_monto: '1000.00',
        total: '17700.00',
      };
      const uno = await crear(ajustes);
      for (const nombre of ['prepare', 'ship', 'deliver']) {
        const res = await accion(uno.id_sales_order, nombre);
        expect(res.status, nombre).toBe(200);
        expect(res.body.data, nombre).toMatchObject(esperado);
      }
      const dos = await crear(ajustes);
      const cancel = await accion(dos.id_sales_order, 'cancel');
      expect(cancel.status).toBe(200);
      expect(cancel.body.data).toMatchObject(esperado);

      const list = await call(a, `/sales-orders?search=${encodeURIComponent(dos.numero)}`);
      expect(list.body.data[0]).toMatchObject(esperado);
    });

    it('un pedido sin ajustes devuelve subtotal = total y descuento/impuesto/envío en 0', async () => {
      // Cliente viejo: no manda ninguno de los 5 campos.
      const data = await crear({ lineas: [{ id_product: F.resma, cantidad: 2 }] });
      for (const key of AJUSTE_KEYS) expect(data, key).toHaveProperty(key);
      expect(data).toMatchObject({
        descuento_tipo: null,
        descuento_valor: '0.00',
        impuesto_tipo: null,
        impuesto_valor: '0.00',
        costo_envio: '0.00',
        subtotal: '36000.00',
        descuento_monto: '0.00',
        impuesto_monto: '0.00',
        total: '36000.00',
      });
      // Igual con el contrato del frontend (manda los 5 campos "vacíos").
      const front = await crear({ lineas: [{ id_product: F.resma, cantidad: 2 }], ...SIN_AJUSTES });
      expect(front).toMatchObject({ subtotal: '36000.00', total: '36000.00', descuento_monto: '0.00', impuesto_monto: '0.00' });
    });

    it('los CHECK de la BD respaldan a zod y se traducen a 400 con mensaje en español', async () => {
      const { id_sales_order: id } = await crear();
      for (const [set, code] of [
        [`descuento_tipo = 'fijo'`, 'PV_DESCUENTO_TIPO_INVALIDO'],
        [`impuesto_valor = 5`, 'PV_IMPUESTO_SIN_TIPO'],
        [`descuento_tipo = 'porcentaje', descuento_valor = 101`, 'PV_DESCUENTO_PORCENTAJE_INVALIDO'],
        [`costo_envio = -1`, 'PV_COSTO_ENVIO_NEGATIVO'],
      ]) {
        const err = await query(`UPDATE sales_orders SET ${set} WHERE id_sales_order = $1`, [id]).catch((e) => e);
        expect(err.code, set).toBe('23514');
        expect(mapSalesOrderError(err), set).toMatchObject({ status: 400, body: { code } });
      }
    });
  });

  // Factura de venta y abonos (migraciones 20261018173425_create_sales_invoices y
  // 20261106220000_sales_invoice_payments_como_compras): mismas reglas que la
  // factura y los pagos de compra.
  describe('factura de venta y abonos', () => {
    const KEY_1 = '0b8e5f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
    const KEY_2 = '1c9f6a3b-2d4e-4f60-9bac-1d2e3f4a5b6c';
    let hoy = '';

    const facturar = (id: string, body: Record<string, unknown> = {}, app = a) =>
      call(app, `/sales-orders/${id}/invoice`, 'POST', { fecha_emision: hoy, fecha_vencimiento: '2099-12-31', ...body });
    const abonar = (id: string, body: Record<string, unknown>, app = a) =>
      call(app, `/sales-orders/${id}/payments`, 'POST', { fecha: hoy, ...body });

    beforeAll(async () => {
      hoy = (await query(`SELECT fecha_bogota()::text AS hoy`)).rows[0].hoy;
    });

    it('facturar descuenta el inventario por defecto; sin stock -> 409; sin descontar no lo toca', async () => {
      const stock = async () => Number((await query('SELECT stock FROM productos WHERE id_product = $1', [F.cuaderno])).rows[0].stock);
      await query('UPDATE productos SET stock = 5 WHERE id_product = $1', [F.cuaderno]);

      const ped = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 3 }] });
      expect((await facturar(ped.id_sales_order)).status).toBe(200);
      expect(await stock()).toBe(2);

      const grande = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 4 }] });
      const sinStock = await facturar(grande.id_sales_order);
      expect(sinStock).toMatchObject({ status: 409, body: { code: 'FV_STOCK_INSUFICIENTE' } });
      expect(sinStock.body.message).toContain('hay 2 y el pedido tiene 4');
      expect(await stock()).toBe(2);

      const sinDescontar = await facturar(grande.id_sales_order, { descuenta_inventario: false });
      expect(sinDescontar.status).toBe(200);
      expect(await stock()).toBe(2);
      await query('UPDATE productos SET stock = 1000 WHERE id_product = $1', [F.cuaderno]);
    });

    it('devoluciones del cliente: suman al stock, reposición resta, reintegro baja el saldo', async () => {
      const stock = async () => Number((await query('SELECT stock FROM productos WHERE id_product = $1', [F.cuaderno])).rows[0].stock);
      const cop = (n: number) => n.toFixed(2);
      await query('UPDATE productos SET stock = 10 WHERE id_product = $1', [F.cuaderno]);
      // 4 cuadernos; facturar descuenta: 10 -> 6.
      const ped = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 4 }] });
      const precio = Number(ped.lineas[0].precio_unitario);
      const total = Number(ped.total);
      expect((await facturar(ped.id_sales_order)).status).toBe(200);
      expect(await stock()).toBe(6);
      const url = `/sales-orders/${ped.id_sales_order}/returns`;

      const creada = await call(a, url, 'POST', { fecha: hoy, motivo: 'No le quedó', lineas: [{ id_product: Number(F.cuaderno), cantidad: 2 }] });
      expect(creada.status, JSON.stringify(creada.body)).toBe(201);
      const dev = creada.body.data.devoluciones[0];
      expect(dev).toMatchObject({ numero: expect.stringMatching(/^DV-\d{4,}$/), valor: cop(2 * precio), mueve_inventario: true, resolucion: null });
      expect(dev.lineas[0]).toMatchObject({ cantidad: 2, precio_unitario: cop(precio), subtotal: cop(2 * precio) });
      expect(await stock()).toBe(8);

      const exceso = await call(a, url, 'POST', { fecha: hoy, motivo: 'x', lineas: [{ id_product: Number(F.cuaderno), cantidad: 3 }] });
      expect(exceso).toMatchObject({ status: 409, body: { code: 'FV_DEV_CANTIDAD_EXCEDE' } });

      const repuesta = await call(a, `${url}/${dev.id_sales_return}/resolve`, 'POST', { resolucion: 'Reposición', fecha: hoy });
      expect(repuesta.status).toBe(200);
      expect(await stock()).toBe(6);
      const otraVez = await call(a, `${url}/${dev.id_sales_return}/resolve`, 'POST', { resolucion: 'Reposición', fecha: hoy });
      expect(otraVez).toMatchObject({ status: 409, body: { code: 'FV_DEV_YA_RESUELTA' } });

      const segunda = await call(a, url, 'POST', { fecha: hoy, motivo: 'Se arrepintió', lineas: [{ id_product: Number(F.cuaderno), cantidad: 1 }] });
      const idDos = segunda.body.data.devoluciones[1].id_sales_return;
      const excede = await call(a, `${url}/${idDos}/resolve`, 'POST', { resolucion: 'Reintegro', fecha: hoy, metodo: 'Efectivo', monto: precio + 0.01 });
      expect(excede).toMatchObject({ status: 409, body: { code: 'FV_DEV_REINTEGRO_EXCEDE' } });
      const reintegro = await call(a, `${url}/${idDos}/resolve`, 'POST', { resolucion: 'Reintegro', fecha: hoy, metodo: 'Efectivo', monto: precio });
      expect(reintegro.body.data.resumen).toEqual({ devuelto: cop(3 * precio), reintegrado: cop(precio), por_resolver: '0' });
      expect(await stock()).toBe(7);

      // El saldo de la factura descuenta el reintegro, en el pedido y en los abonos.
      const saldo = total - precio;
      const got = await call(a, `/sales-orders/${ped.id_sales_order}`);
      expect(got.body.data.factura).toMatchObject({ total: cop(total), pagado: '0.00', reintegrado: cop(precio), saldo: cop(saldo) });
      const abonoGrande = await abonar(ped.id_sales_order, { metodo: 'Efectivo', monto: saldo + 0.01 });
      expect(abonoGrande).toMatchObject({ status: 409, body: { code: 'FV_PAGO_EXCEDE_SALDO' } });
      const abono = await abonar(ped.id_sales_order, { metodo: 'Efectivo', monto: saldo });
      expect(abono.body.data.resumen).toMatchObject({ pagado: cop(saldo), reintegrado: cop(precio), saldo: '0.00', estado: 'Pagada' });
      const pagada = await call(a, `/sales-orders/${ped.id_sales_order}`);
      expect(pagada.body.data.factura).toMatchObject({ estado: 'Pagada', saldo: '0.00', dias_vencida: null });
      await query('UPDATE productos SET stock = 1000 WHERE id_product = $1', [F.cuaderno]);
    });

    it('edita fechas y notas de la factura; no después del primer abono; otro proyecto no la ve', async () => {
      const ped = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 1 }] });
      expect((await facturar(ped.id_sales_order)).status).toBe(200);
      const url = `/sales-orders/${ped.id_sales_order}/invoice`;
      const ayer = new Date(Date.parse(`${hoy}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);

      const editado = await call(a, url, 'PUT', { fecha_emision: ayer, fecha_vencimiento: hoy, notas: ' Ajustada ' });
      expect(editado.status, JSON.stringify(editado.body)).toBe(200);
      expect(editado.body.data.factura).toMatchObject({ fecha_emision: ayer, fecha_vencimiento: hoy, notas: 'Ajustada', total: ped.total });
      expect(await call(a, url, 'PUT', { fecha_emision: hoy, fecha_vencimiento: ayer })).toMatchObject({ status: 400, body: { code: 'FV_FACTURA_VENCIMIENTO_ANTERIOR' } });

      const pago = await call(a, `/sales-orders/${ped.id_sales_order}/payments`, 'POST', { fecha: ayer, metodo: 'Efectivo', monto: 100 });
      expect(pago.status, JSON.stringify(pago.body)).toBe(201);
      expect(await call(a, url, 'PUT', { fecha_emision: hoy, fecha_vencimiento: hoy })).toMatchObject({ status: 400, body: { code: 'FV_FECHA_DESPUES_DE_MOVIMIENTOS' } });
      expect(await call(b, url, 'PUT', { fecha_emision: ayer, fecha_vencimiento: hoy })).toMatchObject({ status: 404 });
    });

    it('vendedores y gastos: comisión sobre la ganancia al final, sobre la venta y fija; baja la ganancia', async () => {
      const ped = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 2 }] });
      const venta = Number(ped.subtotal) - Number(ped.descuento_monto ?? 0);
      const costo = 2 * Number(ped.lineas[0].costo_unitario);
      const ganancia = venta - costo;
      expect((await facturar(ped.id_sales_order)).status).toBe(200);
      const url = `/sales-orders/${ped.id_sales_order}/expenses`;

      const ana = await call(a, '/sellers', 'POST', { nombre: '  Ana Vendedora Qz ', modo_comision: 'Ganancia', valor_comision: 50 });
      expect(ana.status, JSON.stringify(ana.body)).toBe(201);
      expect(ana.body.data).toMatchObject({ nombre: 'Ana Vendedora Qz', modo_comision: 'Ganancia', valor_comision: '50.00', activo: true, comisiones: '0', ventas: 0 });
      const dup = await call(a, '/sellers', 'POST', { nombre: 'ana vendedora qz' });
      expect(dup).toMatchObject({ status: 409, body: { code: 'PV_VENDEDOR_DUPLICADO' } });
      const pct = await call(a, '/sellers', 'POST', { nombre: 'Pct Qz', modo_comision: 'Venta', valor_comision: 101 });
      expect(pct).toMatchObject({ status: 400, body: { code: 'PV_VALIDACION' } });
      const beto = await call(a, '/sellers', 'POST', { nombre: 'Beto Vendedor Qz', modo_comision: 'Fijo', valor_comision: 5000 });
      const idAna = ana.body.data.id_seller;
      const idBeto = beto.body.data.id_seller;

      const comision = await call(a, url, 'POST', { tipo: 'Comisión', fecha: hoy, id_seller: Number(idAna), modo_comision: 'Ganancia', porcentaje: 50 });
      expect(comision.status, JSON.stringify(comision.body)).toBe(201);
      expect(comision.body.data.gastos[0]).toMatchObject({ tipo: 'Comisión', vendedor_nombre: 'Ana Vendedora Qz', porcentaje: '50.00', valor: Math.round(ganancia / 2).toFixed(2) });

      const envio = await call(a, url, 'POST', { tipo: 'Envío', descripcion: 'Domicilio', fecha: hoy, valor: 2000 });
      expect(envio.status).toBe(201);
      const conEnvio = envio.body.data;
      expect(conEnvio.gastos.find((g: any) => g.tipo === 'Comisión').valor).toBe(Math.round((ganancia - 2000) / 2).toFixed(2));

      const fija = await call(a, url, 'POST', { tipo: 'Comisión', fecha: hoy, id_seller: Number(idBeto), modo_comision: 'Fijo', valor: 5000 });
      expect(fija.status).toBe(201);
      const comisiones = Math.round((ganancia - 2000) / 2) + 5000;
      expect(fija.body.data.resumen).toEqual({
        venta: venta.toFixed(2),
        costo: costo.toFixed(2),
        ganancia_bruta: ganancia.toFixed(2),
        comisiones: comisiones.toFixed(2),
        otros_gastos: '2000.00',
        gastos: (comisiones + 2000).toFixed(2),
        ganancia_neta: (ganancia - comisiones - 2000).toFixed(2),
      });

      const repetida = await call(a, url, 'POST', { tipo: 'Comisión', fecha: hoy, id_seller: Number(idAna), modo_comision: 'Fijo', valor: 1 });
      expect(repetida).toMatchObject({ status: 409, body: { code: 'FV_GASTO_VENDEDOR_REPETIDO' } });
      const sinVendedor = await call(a, url, 'POST', { tipo: 'Comisión', fecha: hoy, modo_comision: 'Ganancia', porcentaje: 10 });
      expect(sinVendedor).toMatchObject({ status: 400, body: { code: 'PV_VALIDACION' } });
      const futura = await call(a, url, 'POST', { tipo: 'Preparación', fecha: '2099-01-01', valor: 100 });
      expect(futura).toMatchObject({ status: 400, body: { code: 'FV_GASTO_FECHA_INVALIDA' } });

      // El pedido trae el total de gastos para la ganancia neta.
      const got = await call(a, `/sales-orders/${ped.id_sales_order}`);
      expect(got.body.data.factura.gastos).toBe((comisiones + 2000).toFixed(2));

      // Borrar el envío recalcula la comisión sobre la ganancia.
      const idEnvio = conEnvio.gastos.find((g: any) => g.tipo === 'Envío').id_sales_invoice_expense;
      const borrado = await call(a, `${url}/${idEnvio}`, 'DELETE');
      expect(borrado.status).toBe(200);
      expect(borrado.body.data.gastos.find((g: any) => g.id_seller === idAna).valor).toBe(Math.round(ganancia / 2).toFixed(2));
      expect(await call(a, `${url}/${idEnvio}`, 'DELETE')).toMatchObject({ status: 404, body: { code: 'FV_GASTO_NO_ENCONTRADO' } });

      // Lista de vendedores con lo ganado; desactivar; otro proyecto no los ve.
      const lista = await call(a, '/sellers');
      expect(lista.body.data.find((v: any) => v.id_seller === idBeto)).toMatchObject({ comisiones: '5000.00', ventas: 1 });
      const inactivo = await call(a, `/sellers/${idBeto}`, 'PUT', { nombre: 'Beto Vendedor Qz', modo_comision: 'Fijo', valor_comision: 5000, activo: false });
      expect(inactivo.body.data.activo).toBe(false);
      expect((await call(b, '/sellers')).body.data.some((v: any) => v.id_seller === idAna)).toBe(false);
      expect(await call(b, `/sellers/${idAna}`, 'PUT', { nombre: 'X' })).toMatchObject({ status: 404, body: { code: 'PV_VENDEDOR_NO_ENCONTRADO' } });
      expect(await call(b, url)).toMatchObject({ status: 404, body: { code: 'PV_PEDIDO_NO_ENCONTRADO' } });
    });

    it('comprobante opcional del gasto: al registrar o adjuntado después, una sola vez y sin repetir', async () => {
      const ped = await crear({ lineas: [{ id_product: F.cuaderno, cantidad: 1 }] });
      expect((await facturar(ped.id_sales_order)).status).toBe(200);
      const url = `/sales-orders/${ped.id_sales_order}/expenses`;
      const K1 = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
      const K2 = '8b2c3d4e-5f60-4b7c-9d8e-0f1a2b3c4d5e';

      const conFoto = await call(a, url, 'POST', { tipo: 'Envío', fecha: hoy, valor: 1000, comprobante_key: K1.toUpperCase() });
      expect(conFoto.status, JSON.stringify(conFoto.body)).toBe(201);
      expect(conFoto.body.data.gastos[0].comprobante_key).toBe(K1);
      const repetida = await call(a, url, 'POST', { tipo: 'Otro', fecha: hoy, valor: 500, comprobante_key: K1 });
      expect(repetida).toMatchObject({ status: 409, body: { code: 'FV_GASTO_COMPROBANTE_EN_USO' } });
      const invalida = await call(a, url, 'POST', { tipo: 'Otro', fecha: hoy, valor: 500, comprobante_key: 'foto.jpg' });
      expect(invalida).toMatchObject({ status: 400, body: { code: 'PV_VALIDACION' } });

      const sinFoto = await call(a, url, 'POST', { tipo: 'Preparación', fecha: hoy, valor: 800 });
      const prep = sinFoto.body.data.gastos.find((g: any) => g.tipo === 'Preparación');
      expect(prep.comprobante_key).toBeNull();
      const adjunta = await call(a, `${url}/${prep.id_sales_invoice_expense}/receipt`, 'PUT', { comprobante_key: K2 });
      expect(adjunta.status, JSON.stringify(adjunta.body)).toBe(200);
      expect(adjunta.body.data.gastos.find((g: any) => g.tipo === 'Preparación').comprobante_key).toBe(K2);
      const otraVez = await call(a, `${url}/${prep.id_sales_invoice_expense}/receipt`, 'PUT', { comprobante_key: K1 });
      expect(otraVez).toMatchObject({ status: 409, body: { code: 'FV_GASTO_CON_COMPROBANTE' } });
      expect(await call(a, `${url}/999999999/receipt`, 'PUT', { comprobante_key: K1 })).toMatchObject({ status: 404, body: { code: 'FV_GASTO_NO_ENCONTRADO' } });
    });

    it('factura el pedido: FV-xxxx, total copiado, estado Pendiente y bloquea cancelar/editar', async () => {
      const ped = await crear({ lineas: [{ id_product: F.resma, cantidad: 2 }] });
      const res = await facturar(ped.id_sales_order, { notas: '  A 30 días ' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.factura).toMatchObject({
        numero: expect.stringMatching(/^FV-\d{4,}$/),
        fecha_emision: hoy,
        fecha_vencimiento: '2099-12-31',
        total: '36000.00',
        notas: 'A 30 días',
        pagado: '0.00',
        saldo: '36000.00',
        estado: 'Pendiente',
        dias_vencida: null,
      });

      const otraVez = await facturar(ped.id_sales_order);
      expect(otraVez).toMatchObject({ status: 409, body: { code: 'FV_PEDIDO_YA_FACTURADO' } });

      const cancelar = await accion(ped.id_sales_order, 'cancel');
      expect(cancelar).toMatchObject({ status: 409, body: { code: 'FV_PEDIDO_FACTURADO' } });

      const editar = await call(a, `/sales-orders/${ped.id_sales_order}`, 'PUT', pedido({ lineas: [{ id_product: F.resma, cantidad: 3 }] }));
      expect(editar).toMatchObject({ status: 409, body: { code: 'FV_PEDIDO_FACTURADO' } });

      // Avanzar de estado sí se permite y la factura sigue en la respuesta.
      const preparar = await accion(ped.id_sales_order, 'prepare');
      expect(preparar.status).toBe(200);
      expect(preparar.body.data.factura.total).toBe('36000.00');
    });

    it('vencimiento anterior -> 400; pedido cancelado -> 409; otro proyecto -> 404', async () => {
      const ped = await crear();
      expect(await facturar(ped.id_sales_order, { fecha_vencimiento: '2000-01-01' })).toMatchObject({
        status: 400,
        body: { code: 'FV_FACTURA_VENCIMIENTO_ANTERIOR' },
      });
      expect(await facturar(ped.id_sales_order, {}, b)).toMatchObject({ status: 404, body: { code: 'PV_PEDIDO_NO_ENCONTRADO' } });
      await accion(ped.id_sales_order, 'cancel');
      expect(await facturar(ped.id_sales_order)).toMatchObject({ status: 409, body: { code: 'FV_PEDIDO_CANCELADO' } });
    });

    it('abonos: parcial, total, reglas de la BD, anular y cartera en el pedido', async () => {
      const ped = await crear({ lineas: [{ id_product: F.resma, cantidad: 1 }] }); // 18000
      const id = ped.id_sales_order;

      expect(await call(a, `/sales-orders/${id}/payments`)).toMatchObject({ status: 409, body: { code: 'FV_PEDIDO_NO_FACTURADO' } });
      await facturar(id);

      const vacio = await call(a, `/sales-orders/${id}/payments`);
      expect(vacio.body.data).toEqual({ pagos: [], resumen: { total: '18000.00', pagado: '0', reintegrado: '0', saldo: '18000.00', estado: 'Pendiente' } });

      const efectivo = await abonar(id, { metodo: 'Efectivo', monto: 5000, referencia: ' Recibo 1 ' });
      expect(efectivo.status, JSON.stringify(efectivo.body)).toBe(201);
      expect(efectivo.body.data.resumen).toEqual({ total: '18000.00', pagado: '5000.00', reintegrado: '0', saldo: '13000.00', estado: 'Pago parcial' });
      expect(efectivo.body.data.pagos[0]).toMatchObject({ metodo: 'Efectivo', monto: '5000.00', referencia: 'Recibo 1', comprobante_key: null, anulado_en: null });

      // La cartera se lee del pedido: pagado y saldo de la factura.
      const leido = await call(a, `/sales-orders/${id}`);
      expect(leido.body.data.factura).toMatchObject({ pagado: '5000.00', saldo: '13000.00', estado: 'Pendiente' });

      expect(await abonar(id, { metodo: 'Transferencia', monto: 100 })).toMatchObject({ status: 400, body: { code: 'FV_PAGO_COMPROBANTE_REQUERIDO' } });
      expect(await abonar(id, { metodo: 'Efectivo', monto: 13000.01 })).toMatchObject({ status: 409, body: { code: 'FV_PAGO_EXCEDE_SALDO' } });
      expect(await abonar(id, { metodo: 'Efectivo', monto: 1, fecha: '2099-01-01' })).toMatchObject({ status: 400, body: { code: 'FV_PAGO_FECHA_FUTURA' } });
      expect(await abonar(id, { metodo: 'Efectivo', monto: 1, fecha: '2000-01-01' })).toMatchObject({ status: 400, body: { code: 'FV_PAGO_FECHA_ANTERIOR' } });
      expect(await abonar(id, { metodo: 'Efectivo', monto: 1 }, b)).toMatchObject({ status: 404, body: { code: 'PV_PEDIDO_NO_ENCONTRADO' } });

      const transferencia = await abonar(id, { metodo: 'Transferencia', monto: 13000, comprobanteKey: KEY_1.toUpperCase() });
      expect(transferencia.status, JSON.stringify(transferencia.body)).toBe(201);
      expect(transferencia.body.data.resumen).toMatchObject({ pagado: '18000.00', saldo: '0.00', estado: 'Pagada' });
      expect((await call(a, `/sales-orders/${id}`)).body.data.factura.estado).toBe('Pagada');

      // Una foto respalda un solo abono, también en otra factura.
      const otro = await crear();
      await facturar(otro.id_sales_order);
      expect(await abonar(otro.id_sales_order, { metodo: 'Transferencia', monto: 1, comprobanteKey: KEY_1 })).toMatchObject({
        status: 409,
        body: { code: 'FV_PAGO_COMPROBANTE_EN_USO' },
      });

      // Anular: deja de contar y libera el saldo; no se anula dos veces.
      const pagos = transferencia.body.data.pagos as { id_sales_invoice_payment: string; metodo: string }[];
      // Orden por fecha e id numérico: el efectivo (primero) va antes que la transferencia.
      expect(pagos.map((pago) => pago.metodo)).toEqual(['Efectivo', 'Transferencia']);
      const idPago = pagos[1].id_sales_invoice_payment;
      expect(await call(a, `/sales-orders/${id}/payments/${idPago}/void`, 'POST', { motivo: '  ' })).toMatchObject({
        status: 400,
        body: { code: 'FV_PAGO_MOTIVO_REQUERIDO' },
      });
      const anulado = await call(a, `/sales-orders/${id}/payments/${idPago}/void`, 'POST', { motivo: 'Transferencia rechazada' });
      expect(anulado.status, JSON.stringify(anulado.body)).toBe(200);
      expect(anulado.body.data.resumen).toMatchObject({ pagado: '5000.00', saldo: '13000.00', estado: 'Pago parcial' });
      expect(anulado.body.data.pagos[1]).toMatchObject({ motivo_anulacion: 'Transferencia rechazada', anulado_en: expect.any(String) });
      expect(await call(a, `/sales-orders/${id}/payments/${idPago}/void`, 'POST', { motivo: 'otra vez' })).toMatchObject({
        status: 409,
        body: { code: 'FV_PAGO_YA_ANULADO' },
      });
      expect(await call(a, `/sales-orders/${otro.id_sales_order}/payments/${idPago}/void`, 'POST', { motivo: 'x' })).toMatchObject({
        status: 404,
        body: { code: 'FV_PAGO_NO_ENCONTRADO' },
      });

      // El saldo liberado se puede volver a abonar (con otra foto).
      const reabono = await abonar(id, { metodo: 'Transferencia', monto: 13000, comprobanteKey: KEY_2 });
      expect(reabono.body.data.resumen.estado).toBe('Pagada');
    });
  });
});
