-- El pedido de venta se puede editar (cabecera, ajustes como el domicilio y líneas)
-- mientras no se haya entregado: Pendiente, En preparación, Listo para despachar y
-- En camino (2026-12-11, decisión de Miguel: "así esté en camino, con tal que todavía
-- no se haya entregado"). Entregado y Cancelado siguen sin editarse. El stock se mueve
-- con la factura y las líneas facturadas siguen bloqueadas (trg_sol_15_facturado).
-- Se puede correr dos veces.

CREATE OR REPLACE FUNCTION public.sales_orders_check_editable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_cabecera_cambia boolean;
begin
  if new.id_own_project is distinct from old.id_own_project
     or new.numero is distinct from old.numero then
    perform public.so_raise('PV_CAMPO_INMUTABLE',
      format('El proyecto y el número del pedido %s no se pueden modificar.', old.numero));
  end if;

  v_cabecera_cambia :=
       new.id_customer     is distinct from old.id_customer
    or new.fecha           is distinct from old.fecha
    or new.fecha_entrega   is distinct from old.fecha_entrega
    or new.notas           is distinct from old.notas
    or new.descuento_tipo  is distinct from old.descuento_tipo
    or new.descuento_valor is distinct from old.descuento_valor
    or new.impuesto_tipo   is distinct from old.impuesto_tipo
    or new.impuesto_valor  is distinct from old.impuesto_valor
    or new.costo_envio     is distinct from old.costo_envio;

  -- Pedido con borrado lógico que sigue borrado: no se edita (sí se puede restaurar).
  if old.deleted_at is not null and new.deleted_at is not null and v_cabecera_cambia then
    perform public.so_raise('PV_PEDIDO_ELIMINADO',
      format('El pedido %s está eliminado y no se puede editar.', old.numero));
  end if;

  if old.estado not in ('Pendiente', 'En preparación', 'Listo para despachar', 'En camino') and v_cabecera_cambia then
    perform public.so_raise('PV_PEDIDO_NO_EDITABLE',
      format('El pedido %s está en estado %s; solo se puede editar mientras no se haya entregado.', old.numero, old.estado));
  end if;

  if old.deleted_at is null and new.deleted_at is not null and old.estado <> 'Pendiente' then
    perform public.so_raise('PV_BORRADO_NO_PERMITIDO',
      format('El pedido %s está en estado %s; solo se puede eliminar en Pendiente.', old.numero, old.estado));
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.sales_order_lines_before_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_order_id bigint;
  v_order    record;
  v_prod     record;
  v_lineas   integer;
begin
  if tg_op = 'DELETE' then
    v_order_id := old.id_sales_order;
  else
    v_order_id := new.id_sales_order;
  end if;

  if tg_op = 'UPDATE' and new.id_sales_order is distinct from old.id_sales_order then
    perform public.so_raise('PV_CAMPO_INMUTABLE',
      'Una línea no se puede mover a otro pedido de venta.');
  end if;

  select id_own_project, numero, estado, deleted_at
    into v_order
    from public.sales_orders
   where id_sales_order = v_order_id
     for update;

  if not found then
    -- DELETE en cascada desde un borrado físico del pedido (ya validado allí).
    if tg_op = 'DELETE' then
      return old;
    end if;
    perform public.so_raise('PV_PEDIDO_NO_ENCONTRADO',
      format('El pedido de venta %s no existe.', v_order_id));
  end if;

  if v_order.deleted_at is not null then
    perform public.so_raise('PV_PEDIDO_ELIMINADO',
      format('El pedido %s está eliminado; no se pueden modificar sus líneas.', v_order.numero));
  end if;

  if v_order.estado not in ('Pendiente', 'En preparación', 'Listo para despachar', 'En camino') then
    perform public.so_raise('PV_PEDIDO_NO_EDITABLE',
      format('El pedido %s está en estado %s; sus líneas solo se pueden modificar mientras no se haya entregado.',
             v_order.numero, v_order.estado));
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  if tg_op = 'INSERT' or new.id_product is distinct from old.id_product then
    select id_own_project, nombre, sku, precio_venta_linea, deleted_at
      into v_prod
      from public.productos
     where id_product = new.id_product;

    if not found then
      perform public.so_raise('PV_PRODUCTO_NO_ENCONTRADO',
        format('El producto %s no existe.', new.id_product));
    end if;

    if v_prod.id_own_project <> v_order.id_own_project then
      perform public.so_raise('PV_PRODUCTO_OTRO_PROYECTO',
        format('El producto %s no pertenece al proyecto del pedido %s.', new.id_product, v_order.numero));
    end if;

    if v_prod.deleted_at is not null then
      perform public.so_raise('PV_PRODUCTO_ELIMINADO',
        format('El producto "%s" está eliminado.', v_prod.nombre));
    end if;

    if exists (
      select 1 from public.sales_order_lines l
       where l.id_sales_order = v_order_id
         and l.id_product = new.id_product
         and (tg_op = 'INSERT' or l.id_sales_order_line <> new.id_sales_order_line)
    ) then
      perform public.so_raise('PV_PRODUCTO_REPETIDO',
        format('El producto "%s" ya está en el pedido %s.', v_prod.nombre, v_order.numero));
    end if;

    new.producto_nombre := v_prod.nombre;
    new.referencia      := v_prod.sku;
    -- Si no se envía precio, se toma el precio de venta en línea actual del producto.
    new.precio_unitario := coalesce(new.precio_unitario, v_prod.precio_venta_linea);
  else
    -- El producto no cambia: el snapshot tampoco.
    new.producto_nombre := old.producto_nombre;
    new.referencia      := old.referencia;
  end if;

  if tg_op = 'INSERT' then
    select count(*) into v_lineas
      from public.sales_order_lines
     where id_sales_order = v_order_id;

    if v_lineas >= 50 then
      perform public.so_raise('PV_MAX_LINEAS',
        format('El pedido %s ya tiene el máximo de 50 líneas.', v_order.numero));
    end if;
  end if;

  return new;
end;
$function$;
