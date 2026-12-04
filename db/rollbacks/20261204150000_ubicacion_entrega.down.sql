ALTER TABLE sales_orders DROP CONSTRAINT IF EXISTS sales_orders_entrega_coords_chk;
ALTER TABLE sales_orders DROP COLUMN IF EXISTS entrega_latitud, DROP COLUMN IF EXISTS entrega_longitud;
