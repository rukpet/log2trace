// The single port table. Everything derives from one base number.
//
//   BREW_PORT_BASE=4000 (default)  ->  shop 4000, gateway 4100, then 4101, 4102 ... ops 4400

/** Service processes in port order: gateway is base+100, the next one base+101, and so on. */
export const SERVICES = [
  'gateway', 'auth', 'order', 'menu', 'inventory',
  'loyalty', 'payment', 'kitchen', 'notify', 'settlement',
];

export function portBase() {
  return Number(process.env.BREW_PORT_BASE) || 4000;
}

/** Port of a service name, of the customer-facing 'shop' (the base) or of the internal 'ops' console. */
export function portOf(name, base = portBase()) {
  if (name === 'shop') return base;
  if (name === 'ops') return base + 400;
  const index = SERVICES.indexOf(name);
  if (index < 0) throw new Error(`unknown service "${name}"`);
  return base + 100 + index;
}

/** Every process the launcher starts, with its port. */
export function allProcesses(base = portBase()) {
  return ['shop', 'ops', ...SERVICES].map(name => ({ name, port: portOf(name, base) }));
}
