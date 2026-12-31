/** All adapters supplied to a command share one transaction and expire together. */
export type UnitOfWork<Ports> = <Result>(
  command: (ports: Ports) => Promise<Result>,
) => Promise<Result>;
