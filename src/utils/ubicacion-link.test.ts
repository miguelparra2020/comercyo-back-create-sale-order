import { describe, expect, it, vi } from 'vitest';
import { linkPermitido, puntoDeTexto, resolverLink } from './ubicacion-link';

describe('ubicación desde un link (2026-12-16)', () => {
  it('lee los formatos comunes', () => {
    expect(puntoDeTexto('https://maps.google.com/?q=4.8133,-75.6961')).toEqual({ lat: 4.8133, lng: -75.6961 });
    expect(puntoDeTexto('https://www.google.com/maps/place/Pereira/@4.8087,-75.6906,15z/data=!3d4.81333!4d-75.69611')).toEqual({ lat: 4.81333, lng: -75.69611 });
    expect(puntoDeTexto('https://www.google.com/maps/@4.80,-75.69,17z')).toEqual({ lat: 4.8, lng: -75.69 });
    expect(puntoDeTexto('https://www.google.com/maps/search/4.814,+-75.70?entry=tts')).toEqual({ lat: 4.814, lng: -75.7 });
    expect(puntoDeTexto('https://maps.apple.com/?ll=4.81,-75.69&q=Casa')).toEqual({ lat: 4.81, lng: -75.69 });
    expect(puntoDeTexto('4.81, -75.69')).toEqual({ lat: 4.81, lng: -75.69 });
    expect(puntoDeTexto('https://www.google.com/maps/place/Parque+Olaya')).toBeNull();
    expect(puntoDeTexto('https://maps.google.com/?q=0,0')).toBeNull();
  });

  it('solo sigue links de mapas', () => {
    expect(linkPermitido('https://maps.app.goo.gl/abc')).not.toBeNull();
    expect(linkPermitido('https://evil.com/maps')).toBeNull();
    expect(linkPermitido('http://maps.app.goo.gl/abc')).toBeNull();
  });

  it('resuelve el link corto siguiendo la redirección', async () => {
    const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://www.google.com/maps/place/X/data=!3d4.82!4d-75.7' } }));
    expect(await resolverLink('https://maps.app.goo.gl/AbC123', f as unknown as typeof fetch)).toEqual({ lat: 4.82, lng: -75.7 });
    expect(await resolverLink('https://otra.com/x', f as unknown as typeof fetch)).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });
});
