-- No se recomienda deshacer: vuelve a exponer los pedidos a la llave pública.
GRANT SELECT ON public.v_sales_orders TO anon, authenticated;
GRANT SELECT ON public.v_purchase_orders TO anon, authenticated;
