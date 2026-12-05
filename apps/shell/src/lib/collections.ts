/** Small helpers over the built-in collections. */

/** Add `value` to the list `map` holds under `key`, starting one if there is none. */
export function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
