export const DEFAULT_BACKGROUND = Object.freeze({ red: 32, green: 32, blue: 32 });

export function transientError(message, code) {
  return Object.assign(new Error(message), { code, retryable: true });
}

export function validateColors(colors) {
  if (!Array.isArray(colors) || colors.length !== 12) throw new TypeError('Se necesitan exactamente 12 colores RGB.');
  return Array.from(colors, color => {
    if (!color || !['red', 'green', 'blue'].every(channel => Number.isInteger(color[channel]) && color[channel] >= 0 && color[channel] <= 255)) {
      throw new TypeError('Los canales RGB deben ser enteros entre 0 y 255.');
    }
    return { red: color.red, green: color.green, blue: color.blue };
  });
}

export const normalizeName = name => name.toLowerCase().replace(/^(?:corsair|razer)\s*/, '').replace(/[^a-z0-9]/g, '');
export const selectedName = (name, names = []) => names.length === 0 || names.some(candidate => normalizeName(candidate) === normalizeName(name));
