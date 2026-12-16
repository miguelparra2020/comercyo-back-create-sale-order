// 2026-12-16 (Miguel): ubicar la entrega pegando el link de ubicación que manda el cliente
// (Google Maps, WhatsApp, links cortos maps.app.goo.gl, Apple Maps o "lat, lng").

export type Punto = { lat: number; lng: number };

const valido = (lat: number, lng: number): Punto | null =>
  Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)
    ? { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 }
    : null;

const NUM = '(-?\\d{1,3}(?:\\.\\d+)?)';

/** Coordenadas dentro de un link o texto; null si no trae. */
export function puntoDeTexto(texto: string): Punto | null {
  let t = texto.trim();
  try {
    t = decodeURIComponent(t);
  } catch {
    /* texto con % sueltos */
  }
  const patrones = [
    new RegExp(`!3d${NUM}!4d${NUM}`), // pin exacto del lugar
    new RegExp(`[?&](?:q|query|ll|sll|destination|daddr|center)=(?:loc:)?${NUM},\\s*${NUM}`),
    new RegExp(`@${NUM},${NUM}`), // centro del mapa
    new RegExp(`/maps/(?:place|search|dir)/[^?]*?${NUM},\\+?\\s*${NUM}`),
    new RegExp(`^${NUM}\\s*,\\s*${NUM}$`), // "4.81, -75.69"
  ];
  for (const re of patrones) {
    const m = re.exec(t);
    if (m) {
      const p = valido(Number(m[1]), Number(m[2]));
      if (p) return p;
    }
  }
  return null;
}

// Solo se siguen links de mapas conocidos (nada de URLs arbitrarias desde el servidor).
const HOSTS = /^(?:maps\.app\.goo\.gl|goo\.gl|g\.co|maps\.google\.[a-z.]+|(?:www\.)?google\.[a-z.]+|maps\.apple\.com|waze\.com|www\.waze\.com|ul\.waze\.com)$/i;

export function linkPermitido(url: string): URL | null {
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' && HOSTS.test(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

/** Sigue las redirecciones de un link corto (máx. 5) y saca las coordenadas. */
export async function resolverLink(url: string, fetchFn: typeof fetch = fetch): Promise<Punto | null> {
  const directo = puntoDeTexto(url);
  if (directo) return directo;
  let actual = linkPermitido(url);
  for (let i = 0; actual && i < 5; i++) {
    const r = await fetchFn(actual.toString(), { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    const destino = r.headers.get('location');
    if (!destino) {
      // Sin redirección: a veces la página trae el link completo adentro.
      if (r.status === 200) {
        const html = (await r.text()).slice(0, 200_000);
        const m = /https:\/\/www\.google\.[a-z.]+\/maps[^"'\s<>]+/.exec(html);
        return m ? puntoDeTexto(m[0]) : null;
      }
      return null;
    }
    const p = puntoDeTexto(destino);
    if (p) return p;
    actual = linkPermitido(new URL(destino, actual).toString());
  }
  return null;
}
