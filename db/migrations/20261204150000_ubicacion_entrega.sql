-- Ubicar la entrega en el mapa (2026-12-04): los pedidos manuales y los de
-- Dropi del panel no tienen pin (solo dirección escrita). Desde Rutas de
-- entrega la tienda puede poner el pin a mano antes de salir. Si el pedido
-- del marketplace ya traía pin, el de aquí lo reemplaza en la ruta.
ALTER TABLE sales_orders
  ADD COLUMN IF NOT EXISTS entrega_latitud numeric(9,6),
  ADD COLUMN IF NOT EXISTS entrega_longitud numeric(9,6);

ALTER TABLE sales_orders DROP CONSTRAINT IF EXISTS sales_orders_entrega_coords_chk;
ALTER TABLE sales_orders ADD CONSTRAINT sales_orders_entrega_coords_chk CHECK (
  (entrega_latitud IS NULL AND entrega_longitud IS NULL)
  OR (entrega_latitud BETWEEN -90 AND 90 AND entrega_longitud BETWEEN -180 AND 180)
);
