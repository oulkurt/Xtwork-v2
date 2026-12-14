const activeLeaseGateOwners = new Set<symbol>();

export function isXtworkCheckoutLeaseGateEnabled(): boolean {
  return activeLeaseGateOwners.size > 0;
}

export function enableXtworkCheckoutLeaseGate(owner: symbol): void {
  activeLeaseGateOwners.add(owner);
}

export function disableXtworkCheckoutLeaseGate(owner: symbol): void {
  activeLeaseGateOwners.delete(owner);
}
