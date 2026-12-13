import { describe, it, expect } from 'vitest';
import { toDateOnly, toLineDto, toOrderDto, TRANSICIONES } from './sales-orders.service';

describe('toDateOnly', () => {
  it('deja intacto el texto YYYY-MM-DD que devuelve to_char', () => {
    expect(toDateOnly('2026-10-15')).toBe('2026-10-15');
  });

  it('un Date de pg (medianoche local) no se desplaza un día, sea cual sea la zona horaria', () => {
    // node-postgres parses `date` as new Date(y, m, d) in local time.
    expect(toDateOnly(new Date(2026, 9, 15))).toBe('2026-10-15');
    expect(toDateOnly(new Date(2026, 0, 1))).toBe('2026-01-01');
  });
});

describe('TRANSICIONES', () => {
  it('cada acción lleva al estado de la máquina de estados (preparar/despachar/entregar/cancelar)', () => {
    expect(TRANSICIONES).toEqual({
      prepare: 'En preparación',
      ready: 'Listo para despachar',
      ship: 'En camino',
      deliver: 'Entregado',
      cancel: 'Cancelado',
    });
  });
});

describe('toOrderDto', () => {
  it('convierte tipos según el contrato del API', () => {
    const dto = toOrderDto(
      {
        id_sales_order: '9007199254740993',
        id_own_project: '1',
        numero: 'PED-0001',
        id_customer: '5',
        cliente_nombre: 'Laura Gómez',
        fecha: '2026-10-15',
        fecha_entrega: '2026-10-18',
        notas: '',
        estado: 'Entregado',
        descuento_tipo: 'porcentaje',
        descuento_valor: '10.00',
        impuesto_tipo: 'valor',
        impuesto_valor: '1000.00',
        costo_envio: '8000.00',
        subtotal: '36000.00',
        descuento_monto: '3600.00',
        impuesto_monto: '1000.00',
        total: '41400.00',
        atrasado: false,
        origen: 'Marketplace',
        condicion_pago: 'contra_entrega',
        entrega: 'recoger',
        km_cobrados: null,
        franja_entrega: null,
        medio_pago_tipo: 'nequi',
        medio_pago_nombre: 'Nequi',
        entregado_en: new Date('2026-10-17T20:30:00.000Z'),
        created_at: new Date('2026-10-15T15:00:00.000Z'),
        updated_at: null,
      },
      [
        toLineDto({
          id_sales_order_line: '456',
          id_product: '789',
          producto_nombre: 'Resma carta',
          referencia: 'RES-CARTA',
          cantidad: '2',
          precio_unitario: '18000.00',
          subtotal: '36000.00',
          costo_unitario: '12000.00',
        }),
      ]
    );

    expect(dto).toEqual({
      id_sales_order: '9007199254740993',
      id_own_project: 1,
      numero: 'PED-0001',
      id_customer: '5',
      cliente_nombre: 'Laura Gómez',
      fecha: '2026-10-15',
      fecha_entrega: '2026-10-18',
      notas: '',
      estado: 'Entregado',
      descuento_tipo: 'porcentaje',
      descuento_valor: '10.00',
      impuesto_tipo: 'valor',
      impuesto_valor: '1000.00',
      costo_envio: '8000.00',
      subtotal: '36000.00',
      descuento_monto: '3600.00',
      impuesto_monto: '1000.00',
      total: '41400.00',
      atrasado: false,
      origen: 'Marketplace',
      condicion_pago: 'contra_entrega',
      forma_pago: 'contado',
      plazo_dias: null,
      entrega: 'recoger',
      km_cobrados: null,
      franja_entrega: null,
      medio_pago: { tipo: 'nequi', nombre: 'Nequi' },
      dropshipper: null,
      entregado_en: '2026-10-17T20:30:00.000Z',
      created_at: '2026-10-15T15:00:00.000Z',
      updated_at: null,
      factura: null,
      lineas: [
        {
          id_sales_order_line: '456',
          id_product: '789',
          id_service: null,
          producto_nombre: 'Resma carta',
          referencia: 'RES-CARTA',
          cantidad: 2,
          precio_unitario: '18000.00',
          subtotal: '36000.00',
          costo_unitario: '12000.00',
          foto_url: null,
        },
      ],
    });
  });

  it('pedido que entró por la tienda de un dropshipper: trae su tienda', () => {
    const dto = toOrderDto(
      {
        id_sales_order: '237', id_own_project: '9', numero: 'PED-0079', id_customer: '5', cliente_nombre: 'Cliente',
        fecha: '2026-11-20', fecha_entrega: '2026-11-22', notas: '', estado: 'En preparación',
        descuento_tipo: null, descuento_valor: '0', impuesto_tipo: null, impuesto_valor: '0', costo_envio: '0',
        subtotal: '50600', descuento_monto: '0', impuesto_monto: '0', total: '50600', atrasado: false,
        origen: 'Marketplace', entregado_en: null, created_at: '2026-11-21T00:14:08Z', updated_at: null,
        dropshipper_id: '13', dropshipper_tienda: 'Manu Market', dropshipper_slug: 'manu-market',
      },
      []
    );
    expect(dto.dropshipper).toEqual({ id: '13', nombre_tienda: 'Manu Market', slug: 'manu-market' });
  });

  it('un pedido sin ajustes: tipos null, valores y montos en 0, subtotal = total', () => {
    const sinAjustes = {
      descuento_tipo: null,
      descuento_valor: '0.00',
      impuesto_tipo: null,
      impuesto_valor: '0.00',
      costo_envio: '0.00',
      subtotal: '51000.00',
      descuento_monto: '0.00',
      impuesto_monto: '0.00',
      total: '51000.00',
    };
    expect(toOrderDto(sinAjustes, [])).toMatchObject(sinAjustes);
  });

  it('atrasado solo es true si la BD devolvió exactamente true', () => {
    expect(toOrderDto({ atrasado: null }, []).atrasado).toBe(false);
    expect(toOrderDto({ atrasado: 't' }, []).atrasado).toBe(false);
    expect(toOrderDto({ atrasado: true }, []).atrasado).toBe(true);
  });
});

describe('líneas de servicio (tarea 12)', () => {
  it('una línea sin producto sale con id_product null y su id_service', () => {
    expect(
      toLineDto({ id_sales_order_line: '9', id_product: null, id_service: '42', producto_nombre: 'Corte', referencia: 'SERV-42', cantidad: 1, precio_unitario: '25000.00', subtotal: '25000.00', costo_unitario: '0.00' })
    ).toMatchObject({ id_product: null, id_service: '42', producto_nombre: 'Corte', costo_unitario: '0.00' });
    expect(toLineDto({ id_sales_order_line: '1', id_product: '5', producto_nombre: 'Cable', referencia: 'C', cantidad: 1, precio_unitario: '1', subtotal: '1', costo_unitario: '0', foto_url: 'https://pub.r2.dev/a.jpg' }).foto_url).toBe('https://pub.r2.dev/a.jpg');
  });
});
