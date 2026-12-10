// Chaos switches. The gateway owns the current values; every order carries a
// snapshot of the switches that are on in the `x-chaos` header ("slowCard,flakyInventory"),
// and services forward it to whoever they call. So one order sees one consistent world.

export const SWITCHES = ['slowCard', 'declineCards', 'flakyInventory', 'kitchenBacklog'];

export function encodeChaos(set) {
  return [...set].join(',');
}

export function decodeChaos(header) {
  const on = new Set();
  for (const name of String(header ?? '').split(',')) {
    if (SWITCHES.includes(name)) on.add(name);
  }
  return on;
}
