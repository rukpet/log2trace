// A shared module with a variable: a chunk could not follow it through the registry.
export let count = 0;
export function bump(): void {
  count++;
}
