-- Foto principal de un producto (la primera por orden). La usa el detalle del pedido
-- para mostrar la foto de cada línea. Se puede correr dos veces.
CREATE OR REPLACE FUNCTION foto_producto(p_id_product bigint) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT url FROM product_images WHERE id_product = p_id_product ORDER BY orden ASC LIMIT 1
$$;
