export type Lease = {
  join(token: string, member: { refused(reason: string): void; lost(): void }): Promise<string | (() => void)>;
};
export function createLease(options?: object): Lease;
export function refusal(status: number): string | null;
