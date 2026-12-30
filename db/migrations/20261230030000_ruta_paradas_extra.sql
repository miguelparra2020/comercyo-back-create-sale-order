-- Paradas extra en las rutas de entrega (2026-12-30, Miguel): algo que no es un pedido pero va
-- en la ruta del día (entregar o recoger una garantía, un documento, un cambio…). Tienen un
-- concepto, a quién, teléfono, dirección y pin. Salen en la ruta desde su fecha hasta que se
-- marcan hechas o se quitan. Se puede correr dos veces.
CREATE TABLE IF NOT EXISTS ruta_paradas_extra (
  id_parada bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_own_project bigint NOT NULL,
  concepto text NOT NULL CHECK (length(btrim(concepto)) BETWEEN 2 AND 60),
  nombre text NOT NULL CHECK (length(btrim(nombre)) BETWEEN 2 AND 80),
  telefono text,
  direccion text NOT NULL CHECK (length(btrim(direccion)) BETWEEN 3 AND 160),
  detalle_direccion text,
  latitud numeric(9,6),
  longitud numeric(9,6),
  fecha date NOT NULL,
  notas text,
  estado text NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'hecha', 'cancelada')),
  hecha_en timestamptz,
  created_by_user_id bigint,
  updated_by_user_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((latitud IS NULL) = (longitud IS NULL))
);
CREATE INDEX IF NOT EXISTS ruta_paradas_extra_pendientes_idx ON ruta_paradas_extra (id_own_project, fecha) WHERE estado = 'pendiente';
ALTER TABLE ruta_paradas_extra ENABLE ROW LEVEL SECURITY;
