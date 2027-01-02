export function read(): Promise<{ key?: string; token?: string }>;
export function save(values: { key?: string; token?: string }): Promise<unknown>;
