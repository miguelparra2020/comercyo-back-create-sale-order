-- 2026-12-12: las vistas de pedidos se podían leer con la llave pública (anon) y
-- con usuarios de Supabase Auth (authenticated). Solo los backends (conexión
-- propia, rol postgres) las usan. Aplicada en producción el 2026-12-12.
REVOKE ALL ON public.v_sales_orders FROM anon, authenticated;
REVOKE ALL ON public.v_purchase_orders FROM anon, authenticated;
