import { describe, it, expect, vi } from 'vitest';
import { cerrarParadaExtra, crearParadaExtra, despacharRuta, getDeliveryRoutes } from './delivery-routes.service';

const fakeDb = (tienda: object[], pedidos: object[], extras: object[] = []) => {
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes('FROM store_info') ? tienda : sql.includes('ruta_paradas_extra') ? extras : pedidos }));
  return { db: { query } as any, query };
};

describe('getDeliveryRoutes (tarea 56)', () => {
  it('trae la tienda como origen y los pedidos a domicilio Listo para despachar y En camino con su destino', async () => {
    const { db, query } = fakeDb(
      [{ latitud: '4.813330', longitud: '-75.696110', direccion: 'Cra 7 # 20-10' }],
      [
        { id_sales_order: '5', numero: 'PED-0005', cliente_nombre: 'Ana', telefono: '3001112233', direccion: 'Calle 1', detalle_direccion: 'Apto 2', ciudad: 'Pereira', latitud: '4.800000', longitud: '-75.690000', total: '52000.00', fecha_entrega: new Date('2026-11-17T00:00:00Z'), condicion_pago: 'contra_entrega', estado: 'Listo para despachar' },
        { id_sales_order: '6', numero: 'PED-0006', cliente_nombre: 'Luis', telefono: null, direccion: 'Mz 3 casa 4, Dosquebradas', detalle_direccion: null, ciudad: null, latitud: null, longitud: null, total: '10000', fecha_entrega: null, condicion_pago: null, estado: 'En camino' },
      ]
    );
    const r = await getDeliveryRoutes(db, 9);
    expect(r.origen).toEqual({ direccion: 'Cra 7 # 20-10', ubicacion: { lat: 4.81333, lng: -75.69611 } });
    expect(r.paradas).toEqual([
      { id_sales_order: '5', numero: 'PED-0005', cliente: 'Ana', telefono: '3001112233', direccion: 'Calle 1', detalle_direccion: 'Apto 2', ciudad: 'Pereira', ubicacion: { lat: 4.8, lng: -75.69 }, total: 52000, condicion_pago: 'contra_entrega', fecha_entrega: '2026-11-17', estado: 'Listo para despachar', tipo: 'pedido' },
      { id_sales_order: '6', numero: 'PED-0006', cliente: 'Luis', telefono: null, direccion: 'Mz 3 casa 4, Dosquebradas', detalle_direccion: null, ciudad: null, ubicacion: null, total: 10000, condicion_pago: null, fecha_entrega: null, estado: 'En camino', tipo: 'pedido' },
    ]);
    const sql = query.mock.calls.map((c) => c[0]).find((s) => s.includes('FROM sales_orders'))!;
    expect(sql).toContain("so.estado IN ('Listo para despachar', 'En camino')");
    // Ni los del marketplace ni los de Dropi que el cliente recoge.
    expect(sql).toContain("coalesce(mo.entrega, dro.entrega, 'domicilio') <> 'recoger'");
    expect(sql).toContain('so.deleted_at IS NULL');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('so.id_own_project = $1::bigint'), [9]);
  });

  it('sin ubicación de la tienda el origen queda vacío', async () => {
    const { db } = fakeDb([], []);
    expect(await getDeliveryRoutes(db, 9)).toEqual({ origen: { direccion: null, ubicacion: null }, paradas: [] });
  });

  it('salir a ruta pasa a En camino solo los Listo para despachar de la tienda', async () => {
    const query = vi.fn(async () => ({ rows: [{ id: '5' }] }));
    expect(await despacharRuta({ query } as any, { id_own_project: 9, id_user: 7 }, ['5', '6'])).toEqual(['5']);
    const [sql, params] = (query.mock.calls[0] as unknown) as [string, unknown[]];
    expect(sql).toContain("SET estado = 'En camino'");
    expect(sql).toContain("estado = 'Listo para despachar'");
    expect(params).toEqual([9, 7, ['5', '6']]);
  });

  it('paradas extra pendientes (2026-12-30): van al final con su concepto, sin valor', async () => {
    const { db, query } = fakeDb([], [], [
      { id: '3', concepto: 'Garantía', nombre: 'Pedro', telefono: '3005556677', direccion: 'Calle 50 #10-20', detalle_direccion: null, latitud: '4.81', longitud: '-75.7', fecha: '2026-12-30', notas: 'Cambio de cargador' },
    ]);
    const r = await getDeliveryRoutes(db, 9);
    expect(r.paradas).toEqual([
      { id_sales_order: 'extra-3', numero: 'Garantía', cliente: 'Pedro', telefono: '3005556677', direccion: 'Calle 50 #10-20', detalle_direccion: null, ciudad: null, ubicacion: { lat: 4.81, lng: -75.7 }, total: 0, condicion_pago: null, fecha_entrega: '2026-12-30', estado: 'En camino', tipo: 'extra', concepto: 'Garantía', notas: 'Cambio de cargador' },
    ]);
    const sql = query.mock.calls.map((c) => c[0]).find((s) => s.includes('ruta_paradas_extra'))!;
    expect(sql).toContain("estado = 'pendiente' AND fecha <= $2::date");
  });

  it('crear, marcar hecha y quitar una parada extra solo en la tienda', async () => {
    const query = vi.fn(async (sql: string) => (sql.startsWith('INSERT') ? { rows: [{ id: '8' }] } : { rows: [], rowCount: 1 }));
    const scope = { id_own_project: 9, id_user: 7 };
    expect(await crearParadaExtra({ query } as any, scope, { concepto: ' Garantía ', nombre: 'Pedro', direccion: 'Calle 50', fecha: '2026-12-30', ubicacion: { lat: 4.8, lng: -75.7 } })).toEqual({ id: 'extra-8' });
    expect((query.mock.calls[0] as any)[1]).toEqual([9, 'Garantía', 'Pedro', null, 'Calle 50', null, 4.8, -75.7, '2026-12-30', null, 7]);
    expect(await cerrarParadaExtra({ query } as any, scope, '8', 'hecha')).toBe(true);
    expect((query.mock.calls[1] as any)[0]).toContain("estado = 'pendiente'");
    expect((query.mock.calls[1] as any)[1]).toEqual([9, 7, 'hecha', '8']);
  });
});
